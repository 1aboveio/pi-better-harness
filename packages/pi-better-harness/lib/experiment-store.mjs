import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function experimentDigest(value) {
  // Sort object keys so a reference survives JSON transport. Preserve array order.
  return createHash("sha256").update(stringify(value, true)).digest("hex");
}

function stringify(value, sort = false) {
  return JSON.stringify(value, function (key, item) {
    const original = this[key];
    if (original === null || typeof original === "boolean" || typeof original === "string" || Number.isFinite(original) || Array.isArray(original)) return item;
    if (original && [Object.prototype, null].includes(Object.getPrototypeOf(original))) {
      return sort ? Object.fromEntries(Object.keys(original).sort().map(name => [name, original[name]])) : original;
    }
    throw Error("Expected JSON experiment data");
  });
}

export const snapshotExperimentData = value => JSON.parse(stringify(value));

export async function readExperimentRecord(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeExperimentRecord(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function experimentStore(root, scope) {
  const directory = join(root, experimentDigest(scope));
  const runs = join(directory, "runs");
  function runPath(id) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw Error("Invalid experiment run ID");
    return join(runs, id);
  }

  function versionPath(kind, id) {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw Error(`Invalid ${kind} version`);
    return join(directory, kind, `${id}.json`);
  }

  return {
    async listVersions(kind) {
      try {
        return (await readdir(join(directory, kind))).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0, -5));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return [];
      }
    },
    async saveVersion(kind, value) {
      const version = experimentDigest(value);
      await mkdir(join(directory, kind), { recursive: true, mode: 0o700 });
      // Concurrent saves of the same version have the same content.
      await writeExperimentRecord(versionPath(kind, version), value);
      return version;
    },
    async readVersion(kind, version) {
      const value = await readExperimentRecord(versionPath(kind, version));
      if (experimentDigest(value) !== version) throw Error(`Corrupt ${kind} version ${version}`);
      return value;
    },
    async start(header) {
      await mkdir(runs, { recursive: true, mode: 0o700 });
      const folder = runPath(header.id);
      await mkdir(folder, { mode: 0o700 });
      await writeExperimentRecord(join(folder, "run.json"), header);
      return {
        header: value => writeExperimentRecord(join(folder, "run.json"), value),
        source: (index, value) => writeExperimentRecord(join(folder, `source-${index}.json`), value),
        sample: (index, sample, value) => writeExperimentRecord(join(folder, `sample-${index}-${sample}.json`), value),
      };
    },
    async open(id) {
      const folder = runPath(id);
      const header = await readExperimentRecord(join(folder, "run.json"));
      const cases = header.cases.map(item => ({ ...item, samples: [] }));
      for (const name of await readdir(folder)) {
        const source = /^source-(\d+)\.json$/.exec(name);
        const sample = /^sample-(\d+)-(\d+)\.json$/.exec(name);
        if (source) cases[Number(source[1])].reconstruction = await readExperimentRecord(join(folder, name));
        if (sample) cases[Number(sample[1])].samples.push(await readExperimentRecord(join(folder, name)));
      }
      for (const item of cases) item.samples.sort((a, b) => a.number - b.number);
      return { ...header, cases };
    },
    async list() {
      let ids;
      try { ids = await readdir(runs); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
      const headers = [];
      for (const id of ids) {
        try {
          const { cases, ...header } = await readExperimentRecord(join(runPath(id), "run.json"));
          headers.push(header);
        } catch (error) {
          // A concurrent start can have created the directory before committing its header.
          if (error.code !== "ENOENT") throw error;
        }
      }
      return headers.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
    },
  };
}
