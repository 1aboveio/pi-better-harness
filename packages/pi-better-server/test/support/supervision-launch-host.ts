import { createSubagentLaunch } from "../../src/runtime/subagent-launch.ts";

const host = await createSubagentLaunch(process.env.PI_CODING_AGENT_DIR!, "before-restart", undefined);
process.once("message", async input => {
  try {
    // The trusted caller loses the entire reply after the launch commits.
    await host.launchSupervision(input);
    process.send!({ committed: true });
  } catch (error) { process.send!({ error: String(error) }); }
});
