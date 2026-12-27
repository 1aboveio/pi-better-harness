// Run once on a local cache miss. Keep expanded npm credentials inside this
// process. Only a credential-free registry URL or an offline handoff leaves it.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { fileURLToPath } from 'node:url'

const work = dirname(fileURLToPath(import.meta.url))
const [cli, bundledNpm, limit] = process.argv.slice(2)
const fromNpm = createRequire(cli)
const fromDistribution = createRequire(bundledNpm)

function registry(value) {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || /[\r\n]/.test(value)) throw new Error('registry')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

async function prepare() {
  // npm's global mode skips project config, retains user/global precedence and
  // expands environment references without running a workspace CLI command.
  const Config = fromNpm('@npmcli/config')
  const config = new Config({
    ...fromNpm('@npmcli/config/lib/definitions'),
    npmPath: dirname(dirname(cli)), argv: [process.execPath, cli, '--global'],
  })
  await config.load()
  const base = registry(process.env.npm_config_registry?.trim() || process.env.NPM_CONFIG_REGISTRY?.trim() || config.get('registry'))
  const flat = config.flat
  const proxy = flat.httpsProxy || flat.proxy
  const credentials = Object.fromEntries(Object.entries(flat).filter(([key]) =>
    /^\/\/.+:(?:_authToken|_auth|username|_password)$/.test(key)))
  const lock = JSON.parse(readFileSync(join(work, 'npm-lock.json'), 'utf8'))
  const requests = new Map()
  const proxyEnv = Object.keys(process.env).some(key => /^(?:https?_)?proxy$/i.test(key) && process.env[key])
  let prefetch = !!(flat.ca || proxy || proxyEnv)
  if (config.get('cafile') && !flat.ca) throw new Error('ca')
  const { checkPlatform } = fromNpm('npm-install-checks')
  for (const pkg of Object.values(lock.packages)) {
    const { resolved, integrity } = pkg
    if (!resolved) continue
    // An unused platform scope must not change routing or credential selection.
    if (pkg.optional && (pkg.os || pkg.cpu || pkg.libc)) {
      try { checkPlatform(pkg) } catch (error) {
        if (error.code === 'EBADPLATFORM') continue
        throw error
      }
    }
    if (requests.has(integrity)) continue
    // The authenticated lock contains canonical registry.npmjs.org tarball URLs.
    const path = new URL(resolved).pathname.slice(1)
    const scope = path.startsWith('@') && path.split('/')[0]
    const scoped = scope && flat[`${scope}:registry`]
    const root = scoped ? registry(scoped) : base
    const url = new URL(root + path)
    if (!url.href.startsWith(root)) throw new Error('registry')
    // Setting registry to the actual request disables npm's same-host fallback
    // across unrelated paths. npm still selects the longest credential prefix.
    const auth = Object.keys(credentials).length && fromNpm('npm-registry-fetch').getAuth(url.href, { ...credentials, registry: url.href })
    const authorization = auth.token ? `Bearer ${auth.token}` : auth.auth ? `Basic ${auth.auth}` : undefined
    if (authorization && url.protocol !== 'https:') throw new Error('insecure')
    if (authorization || scoped) prefetch = true
    requests.set(integrity, { url: url.href, authorization })
  }
  if (!prefetch) return { registry: base }

  // npm ci may forward Authorization on same-host redirects. Fetch locked
  // archives with npm's own transport, then give ci only verified local files.
  const { getAgent } = fromDistribution('@npmcli/agent')

  const archives = join(work, 'archives')
  mkdirSync(archives, { mode: 0o700 })
  const pending = [...requests.entries()].entries()
  async function download() {
    for (const [index, [integrity, { url, authorization }]] of pending) {
      // Agent options may become CONNECT headers. Never put origin headers
      // there. Verify the intended host even when tunnelling to an IP without SNI.
      const agent = getAgent(url, { proxy, noProxy: flat.noProxy, ca: flat.ca, rejectUnauthorized: true })
      const target = new URL(url)
      const get = target.protocol === 'https:' ? httpsGet : httpGet
      const response = await new Promise((resolve, reject) => {
        get(target, {
          agent, ca: flat.ca, rejectUnauthorized: true, signal: AbortSignal.timeout(30_000),
          checkServerIdentity: (_, cert) => checkServerIdentity(target.hostname.replace(/^\[|\]$/g, ''), cert),
          headers: authorization ? { authorization } : {},
        }, resolve).on('error', reject)
      })
      if (response.statusCode !== 200) {
        response.destroy()
        throw new Error(response.statusCode >= 300 && response.statusCode < 400 ? 'redirect' : String(response.statusCode))
      }
      const hash = createHash('sha512')
      const chunks = []
      let size = 0
      for await (const chunk of response) {
        size += chunk.length
        if (size > Number(limit)) throw new Error('integrity')
        hash.update(chunk)
        chunks.push(chunk)
      }
      if (`sha512-${hash.digest('base64')}` !== integrity) throw new Error('integrity')
      writeFileSync(join(archives, `${index}.tgz`), Buffer.concat(chunks), { flag: 'wx', mode: 0o600 })
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, requests.size) }, download))
  return { offline: true }
}

try {
  process.stdout.write(JSON.stringify(await prepare()))
} catch (error) {
  // Never relay response bodies, proxy URLs, config values or transport errors.
  const code = /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(error.code) ? 'ca' : error.message
  const reason = ['registry', 'ca', 'insecure', 'redirect', 'integrity', '401', '403', '404', '407'].includes(code) ? code : 'network'
  process.stdout.write(JSON.stringify({ error: reason }), () => process.exit(0))
}