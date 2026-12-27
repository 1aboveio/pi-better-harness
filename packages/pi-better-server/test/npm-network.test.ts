import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as createProxy } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspect, promisify } from "node:util";
import { digest, NODE_DISTRIBUTIONS, nodeDistribution } from "../scripts/private-runtime/format.ts";
import { createServerArtifact, ownPackageDir } from "../src/startup/artifact.ts";
import { stageLocalRuntime } from "../src/startup/stage-local.ts";
import type { RuntimePlatform } from "../src/startup/managed-types.ts";
import { privateRuntimeNode } from "./private-runtime-node.ts";

const sdk = "@earendil-works/pi-coding-agent";
const anonymousDep = "fixture-anonymous";
const token = "fixture-npm-bearer-9d321e";

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value));
}

function makeWritable(dir: string) {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(join(dir, entry.name));
  }
}

function archiveNode(t: TestContext, root: string, platform: RuntimePlatform) {
  const { node, version } = privateRuntimeNode();
  const distribution = nodeDistribution(platform, version);
  const npm = dirname(dirname(distribution.npmPath)).slice("node/".length);
  const npmSource = join(dirname(dirname(node)), npm);
  assert.ok(existsSync(join(npmSource, "bin/npm-cli.js")), "the pinned test Node needs its sibling npm distribution");

  const source = join(root, "distribution");
  const fixtureDir = join(source, distribution.directory);
  const fixtureNode = join(source, distribution.executable);
  mkdirSync(dirname(fixtureNode), { recursive: true });
  copyFileSync(node, fixtureNode);
  cpSync(npmSource, join(fixtureDir, npm), { recursive: true });
  // Node may come from a sealed release. The official archive uses writable directories.
  makeWritable(fixtureDir);
  const archive = join(root, basename(distribution.url));
  execFileSync("tar", ["-czf", archive, "-C", source, distribution.directory], { timeout: 30_000 });

  const pins = NODE_DISTRIBUTIONS[platform];
  const original = { ...pins };
  t.after(() => { Object.assign(pins, original); });
  const archiveSha256 = digest(readFileSync(archive));
  Object.assign(pins, { archiveSha256, executableSha256: digest(readFileSync(node)) });
  return { archive, cacheName: `${distribution.directory}-${archiveSha256}.tar.gz` };
}

function artifactFixture(root: string, platform: RuntimePlatform) {
  const production = join(ownPackageDir, "scripts/private-runtime");
  const source = join(root, "source");
  const privateRuntime = join(source, "scripts/private-runtime");
  mkdirSync(privateRuntime, { recursive: true });
  for (const file of ["installer.ts", "format.ts"]) copyFileSync(join(production, file), join(privateRuntime, file));
  mkdirSync(join(source, "src/startup"), { recursive: true });
  copyFileSync(join(ownPackageDir, "src/startup/npm-network.mjs"), join(source, "src/startup/npm-network.mjs"));
  writeJson(join(source, "package.json"), { name: "npm-network-fixture", version: "1.0.0" });
  writeFileSync(join(source, "src/cli.ts"), "throw new Error('staging must not run the CLI');");
  writeFileSync(join(source, "src/server.ts"), `
    import { marker } from ${JSON.stringify(anonymousDep)};
    if (marker !== 'anonymous mirror package') throw new Error('unexpected installed package');
    if (process.env.TOKEN) throw new Error('npm auth escaped into the runtime');
  `);

  const sdkVersion: string = JSON.parse(readFileSync(join(production, "package.json"), "utf8")).dependencies[sdk];
  const dependencies = { [sdk]: sdkVersion, [anonymousDep]: "1.0.0" };
  const manifest = { name: "fixture-dependencies", version: "1.0.0", dependencies, optionalDependencies: { "other-platform": "1.0.0" } };
  const packages: Record<string, unknown> = { "": manifest };
  packages["node_modules/other-platform"] = {
    version: "1.0.0", optional: true, os: [process.platform === "win32" ? "linux" : "win32"],
    resolved: "https://registry.npmjs.org/other-platform/-/other-platform-1.0.0.tgz",
    integrity: `sha512-${createHash("sha512").update("other platform").digest("base64")}`,
  };
  const tarballs = new Map<string, Buffer>();
  for (const [name, version] of Object.entries(dependencies)) {
    const packageRoot = join(root, basename(name));
    const files = join(packageRoot, "package");
    mkdirSync(files, { recursive: true });
    writeJson(join(files, "package.json"), { name, version, type: "module", main: "index.js" });
    writeFileSync(join(files, "index.js"), name === sdk
      ? `export const VERSION = ${JSON.stringify(version)};`
      : "export const marker = 'anonymous mirror package';");
    const bytes = execFileSync("tar", ["-czf", "-", "-C", packageRoot, "package"], { timeout: 5_000 });
    const path = `${name}/-/${basename(name)}-${version}.tgz`;
    packages[`node_modules/${name}`] = {
      version, resolved: `https://registry.npmjs.org/${path}`,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    };
    tarballs.set(`/${name === sdk ? "scoped" : "public"}/${path}`, bytes);
  }
  writeJson(join(privateRuntime, "package.json"), manifest);
  writeJson(join(privateRuntime, "package-lock.json"), { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages });
  return { artifact: createServerArtifact({ platform, packageDir: source }), tarballs };
}

test("cold local staging installs locked packages through an authenticated HTTPS npm mirror", {
  skip: process.platform === "win32" && "fixture uses POSIX tar and OpenSSL",
  timeout: 120_000,
}, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-npm-network-")));
  t.after(() => { makeWritable(home); rmSync(home, { recursive: true, force: true }); });
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const node = archiveNode(t, home, platform);
  const { artifact, tarballs } = artifactFixture(home, platform);

  const key = join(home, "mirror.key");
  const cafile = join(home, "mirror.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture-mirror",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", key, "-out", cafile],
  { timeout: 5_000, stdio: "pipe" });

  const sdkPath = [...tarballs.keys()].find(path => path.startsWith("/scoped/"))!;
  const publicPath = [...tarballs.keys()].find(path => path.startsWith("/public/"))!;
  const requests: { path: string; auth?: string; proxyAuth?: string }[] = [];
  let redirectSdk = false;
  let connections = 0;
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cafile) }, (req, res) => {
    const path = decodeURIComponent(new URL(req.url!, "https://127.0.0.1").pathname);
    const auth = req.headers.authorization;
    requests.push({ path, auth, proxyAuth: req.headers["proxy-authorization"] });
    if (path === sdkPath && auth !== `Bearer ${token}`) {
      res.writeHead(401).end(`unauthorized: ${auth}`);
    } else if (path === sdkPath && redirectSdk) {
      res.writeHead(302, { Location: `/outside/tarball.tgz?credential=${token}` }).end();
    } else {
      const bytes = tarballs.get(path);
      if (bytes) res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(bytes);
      else res.writeHead(404).end("unexpected fixture path");
    }
  });
  server.on("connection", () => { connections++; });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const authority = `127.0.0.1:${address.port}`;
  const origin = `https://${authority}`;
  const tunnels: { target?: string; auth?: string; proxyAuth?: string }[] = [];
  const proxy = createProxy();
  proxy.on("connect", (req, socket, head) => {
    tunnels.push({ target: req.url, auth: req.headers.authorization, proxyAuth: req.headers["proxy-authorization"] });
    if (req.url !== authority || !req.headers["proxy-authorization"]) {
      socket.on("error", () => socket.destroy());
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const target = connect(address.port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      target.write(head);
      target.pipe(socket).pipe(target);
    });
    target.on("error", () => socket.destroy());
    socket.on("error", () => target.destroy());
    socket.on("close", () => target.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); });
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  const proxyHost = `127.0.0.1:${proxyAddress.port}`;

  const project = join(home, "untrusted-project");
  const globalConfig = join(home, "global.npmrc");
  const userConfig = join(home, ".npmrc");
  mkdirSync(project);
  writeJson(join(project, "package.json"), { name: "untrusted-project" });
  writeFileSync(join(project, ".npmrc"), `registry=${origin}/project/\n@earendil-works:registry=${origin}/project/\n//${authority}/:_authToken=fixture-project-secret\nstrict-ssl=false\n`);
  writeFileSync(globalConfig, `registry=${origin}/public/\n`);

  async function coldInstall(name: string, trustMirror = true, overrides: NodeJS.ProcessEnv = {}, callers = 1) {
    requests.length = 0;
    tunnels.length = 0;
    connections = 0;
    const trust = trustMirror ? `cafile=${cafile}` : "strict-ssl=false";
    writeFileSync(userConfig, `@earendil-works:registry=${origin}/scoped/\n//${authority}/scoped/:_authToken=\${TOKEN}\n${trust}\n`);
    const installRoot = join(home, `managed-${name}`);
    mkdirSync(installRoot);
    linkSync(node.archive, join(installRoot, node.cacheName));
    const originalEnv = process.env;
    try {
      process.env = { HOME: home, PATH: originalEnv.PATH, npm_config_globalconfig: globalConfig, TOKEN: token, ...overrides };
      const options = { artifact, installRoot, npmConfigCwd: project, signal: AbortSignal.timeout(45_000) };
      const results = await Promise.allSettled(Array.from({ length: callers }, () => stageLocalRuntime(options)));
      const runtimes = results.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      for (const runtime of runtimes) assert.deepEqual(runtime, runtimes[0]);
      return runtimes[0]!;
    } finally {
      process.env = originalEnv;
    }
  }

  await t.test("concurrent cold installs share one download per compatible package with path-scoped auth", async t => {
    const runtime = await coldInstall("success", true, { npm_config_https_proxy: `http://test:proxy-pass@${proxyHost}` }, 2).catch(error => {
      t.diagnostic(`Mirror paths received before failure: ${requests.map(({ path }) => path).join(", ") || "none"}`);
      throw error;
    });
    assert.ok(existsSync(runtime.manifestPath), "the real npm install and import check must publish a runtime");
    assert.ok(tunnels.length > 0);
    for (const tunnel of tunnels) assert.deepEqual(tunnel, { target: authority, auth: undefined,
      proxyAuth: `Basic ${Buffer.from("test:proxy-pass").toString("base64")}` });
    assert.deepEqual(requests.map(request => request.path).sort(), [sdkPath, publicPath].sort());
    for (const { path, auth, proxyAuth } of requests) {
      assert.equal(auth, path === sdkPath ? `Bearer ${token}` : undefined, path);
      assert.equal(proxyAuth, undefined);
    }
  });

  await t.test("a registry used only by a foreign platform leaves anonymous npm routing unchanged", async () => {
    const work = join(home, "irrelevant-scope");
    mkdirSync(work);
    const cli = join(dirname(dirname(privateRuntimeNode().node)), "lib/node_modules/npm/bin/npm-cli.js");
    const helper = join(work, "npm-network.mjs");
    copyFileSync(join(ownPackageDir, "src/startup/npm-network.mjs"), helper);
    copyFileSync(join(ownPackageDir, "scripts/private-runtime/package-lock.json"), join(work, "npm-lock.json"));
    const registry = `http://${proxyHost}/default/`;
    writeFileSync(join(work, ".npmrc"), `registry=${registry}\n@koromix:registry=http://${proxyHost}/windows/\n`);
    const redirect = (_req: unknown, res: import("node:http").ServerResponse) => res.writeHead(302, { Location: "/final" }).end();
    proxy.on("request", redirect);
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [helper, cli, cli, "1024"], {
        cwd: work, env: { HOME: work, npm_config_globalconfig: join(work, "global.npmrc") },
      });
      assert.deepEqual(JSON.parse(stdout), { registry });
    } finally {
      proxy.off("request", redirect);
    }
  });

  await t.test("PROXY alone routes anonymous HTTP registry downloads through the proxy", async () => {
    const work = join(home, "proxy-only");
    mkdirSync(work);

    const installedNpm = join(dirname(dirname(privateRuntimeNode().node)), "lib/node_modules/npm/bin/npm-cli.js");
    const helper = join(work, "npm-network.mjs");
    copyFileSync(join(ownPackageDir, "src/startup/npm-network.mjs"), helper);
    const bytes = Buffer.from("fixture archive");
    const path = "fixture/-/fixture-1.0.0.tgz";
    writeJson(join(work, "npm-lock.json"), { packages: { "node_modules/fixture": {
      resolved: `https://registry.npmjs.org/${path}`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    } } });
    const received: string[] = [];
    proxy.once("request", (req, res) => { received.push(req.url!); res.end(bytes); });
    const registry = "http://127.0.0.1:1/mirror/";
    const { stdout } = await promisify(execFile)(process.execPath, [helper, installedNpm, installedNpm, "1024"], {
      cwd: work, env: { HOME: work, npm_config_globalconfig: join(work, "global.npmrc"), npm_config_registry: registry, PROXY: `http://${proxyHost}` },
    });
    assert.deepEqual(received, [registry + path]);
    assert.deepEqual(JSON.parse(stdout), { offline: true });
  });

  await t.test("rejects a same-host redirect outside the auth path and redacts its target", async () => {
    redirectSdk = true;
    try {
      await assert.rejects(coldInstall("redirect", true, { npm_config_proxy: `http://${proxyHost}`, npm_config_noproxy: "127.0.0.1" }), (error: Error) => {
        const diagnostic = inspect(error, { depth: null });
        assert.ok(!diagnostic.includes(token), "the error must redact the fixture token");
        assert.match(error.message, /redirect|\bHTTP 302\b/i);
        return true;
      });
      assert.ok(requests.some(({ path, auth }) => path === sdkPath && auth === `Bearer ${token}`), "the scoped fetch must reach the redirect");
      assert.equal(tunnels.length, 0, "noproxy bypasses the configured proxy");
      assert.ok(requests.every(({ path }) => path !== "/outside/tarball.tgz"), "the redirect target must receive no request");
    } finally {
      redirectSdk = false;
    }
  });

  await t.test("reports a proxy refusal without retrying directly", async () => {
    await assert.rejects(coldInstall("proxy", true, { npm_config_proxy: `http://${proxyHost}` }), /407/);
    assert.ok(tunnels.length > 0);
    assert.deepEqual(requests, []);
  });

  await t.test("redacts the failed registry token and the response body", async () => {
    await assert.rejects(coldInstall("unauthorized", true, { TOKEN: "fixture-rejected-token" }), (error: Error) => {
      assert.match(error.message, /401/);
      assert.doesNotMatch(inspect(error, { depth: null }), /fixture-rejected-token/);
      return true;
    });
  });

  await t.test("rejects a corrupted tarball before publication", async () => {
    tarballs.set(sdkPath, Buffer.from("corrupted"));
    await assert.rejects(coldInstall("corrupted"), /integrity mismatch/);
    assert.ok(!existsSync(join(home, "managed-corrupted", "releases", artifact.build.contentId)));
  });

  await t.test("rejects the untrusted TLS mirror despite strict-ssl=false", async () => {
    await assert.rejects(coldInstall("untrusted", false), /certificate|self.signed|TLS/i);
    assert.ok(connections > 0, "the fixture must see a connection attempt");
    assert.deepEqual(requests, [], "the untrusted endpoint must receive no HTTP requests");
  });
});
