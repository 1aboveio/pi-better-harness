import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function experimentDigest(value) {
  // Sort object keys so a reference survives JSON transport. Preserve array order.
  const json = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash("sha256").update(json).digest("hex");
}

export async function readExperimentRecord(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeExperimentRecord(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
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

  return {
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
  };
}
