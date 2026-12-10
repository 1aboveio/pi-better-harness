import registerPromptTools from "../../lib/prompt-tools.mjs";
import { withHarnessCommands } from "../settings/commands.ts";
import { registerNativeInstructionRecording } from "pi-better-subagents/native-instruction-recording.mjs";

export default withHarnessCommands((pi) => {
  if (!process.env.PI_SUBAGENT_PREFLIGHT) registerNativeInstructionRecording(pi);
  return registerPromptTools(pi);
});
