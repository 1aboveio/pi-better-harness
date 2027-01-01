import { testContinuationRecovery } from "./runtime-subagent-park-fixture.ts";

for (const scenario of ["result", "bootstrap", "published", "lease", "pressure"] as const) testContinuationRecovery(scenario);