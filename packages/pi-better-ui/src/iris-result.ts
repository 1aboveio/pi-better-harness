import { IRIS_SOURCE, type createIrisSource } from "./iris-source.ts";
import type { ControlledResult, DataBinding } from "./result-data.ts";
import { publicTable } from "./view.ts";

type Source = ReturnType<typeof createIrisSource>;
type Summary = NonNullable<Awaited<ReturnType<Source["summarize"]>>>;
const fields = ["species", "petal_length_cm_rounded", "sample_id"] as const;
const scope = `${IRIS_SOURCE.id} · virginica · up to 3 rows · species, rounded petal length (cm), redacted sample ID`;

/** Prepare the summary and the only allowed detail projection for this authenticated route. */
export async function irisResult(source: Source, workspace: string, session: string, credential: () => string | undefined)
    : Promise<{ result: ControlledResult; summary: Summary } | undefined> {
  const access = () => {
    const current = credential();
    return current ? { workspace, credential: current } : undefined;
  };
  const initial = source.grant(workspace, access());
  if (!initial) return;
  const { subject, permission } = initial;
  const available = () => {
    const current = source.grant(workspace, access());
    return current?.subject === subject && current.permission === permission;
  };
  const summary = await source.summarize(workspace, access);
  if (!summary || !available()) return;
  const body = publicTable({ title: "Iris summary", publicTable: {
    columns: ["Species", "Count"], rows: Object.entries(summary.counts),
  } });
  const binding: DataBinding | undefined = permission === "summary" ? undefined : {
    descriptor: { action: "sample", scope },
    async read(request) {
      if (!await request.approve() || !request.current()) {
        request.finish({ failure: "declined" });
        return;
      }
      const target = JSON.stringify(request.target);
      const readAt = new Date().toISOString();
      const handle = source.bindTarget({ workspace, session, target }, () => {
        if (!request.current()) return;
        const current = access();
        if (current) return { ...current, session, target };
      }, sample => {
        request.finish({ data: { ...sample, type: "iris-sample", completeness: "sample", limit: 3,
          units: { petal_length_cm_rounded: "cm" }, readAt } });
        return undefined;
      });
      try {
        const ref = handle.select({ species: "virginica", fields, limit: 3 });
        if (!ref || !await handle.read(ref, request.signal) || !handle.deliver(ref, request.signal)) {
          request.finish({ failure: "unavailable" });
        }
      } finally {
        handle.revoke();
      }
    },
  };
  return { summary, result: { workspace, session, body, available, binding } };
}
