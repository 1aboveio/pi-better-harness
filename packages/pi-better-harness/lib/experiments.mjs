import { randomUUID } from "node:crypto";
import { experimentDigest, experimentStore } from "./experiment-store.mjs";

export function createExperiments({ directory, scope, reconstruct, execute }) {
  const store = experimentStore(directory, scope);
  return {
    open: id => store.open(id),
    async run(spec) {
      const pinned = structuredClone(spec);
      const header = { id: randomUUID(), version: 1, status: "running", spec: pinned, cases: pinned.cases };
      const journal = await store.start(header);
      for (const [index, item] of pinned.cases.entries()) {
        const { input, ...reconstruction } = await reconstruct({ target: pinned.target, level: pinned.level, source: item.source });
        await journal.source(index, { ...reconstruction, inputDigest: experimentDigest(input) });
        const sample = { number: 1 };
        for (const arm of ["baseline", "candidate"]) {
          sample[arm] = await execute(structuredClone({ target: pinned.target, level: pinned.level,
            controls: pinned.controls, input, override: pinned.change[arm], arm }));
          await journal.sample(index, 1, sample);
        }
      }
      await journal.header({ ...header, status: "completed" });
      return store.open(header.id);
    },
  };
}
