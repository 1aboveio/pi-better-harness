import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

export const IRIS_SOURCE = Object.freeze({
  id: "seaborn-data/iris",
  version: "71e2436a092d714350de0fc409ca8a8714e7e78f",
  sha256: "9cc1c345c71bcc9b486b74cbf6063fa66f4bb5e0f603a4b3c3471ec2e5e8e355",
});
export const IRIS_SAMPLE_TTL_MS = 60_000;

const IRIS_BYTES = 3858;
const species = ["setosa", "versicolor", "virginica"] as const;
const fields = ["species", "sepal_length_cm_rounded", "petal_length_cm_rounded", "sample_id"] as const;
type Species = typeof species[number];
type Field = typeof fields[number];
type Row = { species: Species; sepalLength: number; petalLength: number };
type Selection = { species: Species; fields: readonly Field[]; limit: number };
type SampleValues = {
  species: Species;
  sepal_length_cm_rounded: number;
  petal_length_cm_rounded: number;
  sample_id: string;
};
type Identity = Readonly<{ subject: string; workspace: string; permission: "summary" | "sample" }>;
type Access = Readonly<{ workspace: string; credential: string }>;
export type IrisTarget = Readonly<{ workspace: string; session: string; target: string }>;
export type IrisSample = Readonly<{
  source: typeof IRIS_SOURCE.id;
  version: typeof IRIS_SOURCE.version;
  species: Species;
  fields: readonly Field[];
  rows: readonly Readonly<Partial<SampleValues>>[];
}>;
type Reference = {
  id: string;
  subject: string;
  expires: number;
  selection: Selection;
  timer: ReturnType<typeof setTimeout>;
  pending?: IrisSample;
};

function selectionOf(input: unknown): Selection | undefined {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 3) return;
  const { species: group, fields: wanted, limit } = input as Record<string, unknown>;
  if (!species.includes(group as Species) || typeof limit !== "number" ||
      !Number.isInteger(limit) || limit < 1 || limit > 3 ||
      !Array.isArray(wanted) || wanted.length < 1 || wanted.length > fields.length) return;
  const requested = [...wanted];
  if (requested.some(field => !fields.includes(field)) || new Set(requested).size !== requested.length) return;
  return { species: group as Species, fields: Object.freeze(requested), limit };
}

async function readIris(path: string): Promise<Row[]> {
  const file = await open(path, "r");
  const bytes = Buffer.alloc(IRIS_BYTES + 1);
  let length = 0;
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid Iris source.");
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
  } finally {
    await file.close();
  }
  const data = bytes.subarray(0, length);
  if (length !== IRIS_BYTES || createHash("sha256").update(data).digest("hex") !== IRIS_SOURCE.sha256) {
    throw new Error("Unexpected Iris source version.");
  }
  // The hash above admits one CSV edition with an unquoted, fixed column order.
  return data.toString("utf8").trimEnd().split("\n").slice(1).map(line => {
    const [sepal, , petal, , group] = line.split(",");
    return { species: group as Species, sepalLength: Number(sepal), petalLength: Number(petal) };
  });
}

function projectSample(rows: Row[], selection: Selection): IrisSample {
  const result = rows.filter(row => row.species === selection.species).slice(0, selection.limit).map(row => {
    const projected: Partial<SampleValues> = {};
    for (const field of selection.fields) {
      switch (field) {
        case "species": projected[field] = row.species; break;
        case "sepal_length_cm_rounded": projected[field] = Math.round(row.sepalLength); break;
        case "petal_length_cm_rounded": projected[field] = Math.round(row.petalLength); break;
        case "sample_id": projected[field] = `iris-sample-${randomUUID()}`; break;
      }
    }
    return Object.freeze(projected);
  });
  return Object.freeze({ source: IRIS_SOURCE.id, version: IRIS_SOURCE.version,
    species: selection.species, fields: selection.fields, rows: Object.freeze(result) });
}

/** Trusted in-process source. The host supplies current authenticated account grants. */
export function createIrisSource({ path, authenticate, now = () => performance.now() }: {
  path: string;
  authenticate: (credential: string) => Identity | undefined;
  now?: () => number;
}) {
  function identity(workspace: string, access: Access | undefined, sample: boolean): Identity | undefined {
    if (!workspace || !access?.credential || access.workspace !== workspace) return;
    const grant = authenticate(access.credential);
    if (grant?.workspace !== workspace || !grant.subject ||
        (grant.permission !== "sample" && (sample || grant.permission !== "summary"))) return;
    return grant;
  }

  async function load() {
    try { return await readIris(path); }
    catch { throw new Error("Iris source unavailable."); }
  }

  async function summarize(workspace: string, currentAccess: () => Access | undefined, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const subject = identity(workspace, currentAccess(), false)?.subject;
    if (!subject) return;
    const rows = await load();
    if (signal?.aborted || identity(workspace, currentAccess(), false)?.subject !== subject) return;
    const counts = { setosa: 0, versicolor: 0, virginica: 0 };
    for (const row of rows) ++counts[row.species];
    return { source: IRIS_SOURCE.id, version: IRIS_SOURCE.version, total: rows.length, counts };
  }

  function bindTarget(binding: IrisTarget, currentAccess: () => (IrisTarget & Access) | undefined,
      receive: (sample: IrisSample) => undefined) {
    const { workspace, session, target } = binding;
    let current: Reference | undefined;
    let reading = false;
    let revoked = false;

    function clear() {
      if (current) clearTimeout(current.timer);
      current = undefined;
    }

    function sampleSubject() {
      const access = currentAccess();
      if (!session || !target || access?.session !== session || access.target !== target) return;
      return identity(workspace, access, true)?.subject;
    }

    function authorized(entry: Reference) {
      if (current !== entry) return false;
      if (now() < entry.expires && sampleSubject() === entry.subject && current === entry && now() < entry.expires) return true;
      if (current === entry) clear();
      return false;
    }

    return Object.freeze({
      // Called after explicit confirmation on the active local route.
      select(input: unknown): string | undefined {
        clear();
        if (revoked) return;
        const selection = selectionOf(input);
        if (!selection) return;
        const subject = sampleSubject();
        if (!subject || revoked) return;
        const id = randomUUID();
        const timer = setTimeout(() => { if (current?.id === id) clear(); }, IRIS_SAMPLE_TTL_MS).unref();
        current = { id, subject, expires: now() + IRIS_SAMPLE_TTL_MS, selection, timer };
        return id;
      },
      async read(ref: string, signal?: AbortSignal): Promise<boolean> {
        const entry = current;
        if (reading || signal?.aborted || !entry || entry.id !== ref || entry.pending || !authorized(entry)) return false;
        reading = true;
        try {
          const rows = await load();
          if (!authorized(entry) || signal?.aborted) return false;
          entry.pending = projectSample(rows, entry.selection);
          return true;
        } finally {
          reading = false;
        }
      },
      deliver(ref: string, signal?: AbortSignal): boolean {
        const entry = current;
        if (!entry?.pending || entry.id !== ref) return false;
        if (!authorized(entry) || signal?.aborted) {
          if (current === entry) clear();
          return false;
        }
        const sample = entry.pending;
        clear();
        receive(sample);
        return true;
      },
      revoke() {
        revoked = true;
        clear();
      },
    });
  }

  return Object.freeze({ summarize, bindTarget, grant: (workspace: string, access: Access | undefined) => identity(workspace, access, false) });
}
