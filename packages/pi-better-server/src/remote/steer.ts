import { randomUUID } from "node:crypto";
import type { DaemonClient } from "../client.ts";
import { HOSTED_INPUT_CAPABILITY } from "../protocol.ts";
import type { Subcommand } from "./context.ts";
import { resolveSession } from "./sessions.ts";

/**
 * Deliver text to a session the way a person typing would: queued as steering
 * mid-turn, otherwise as the prompt that starts a turn. Returns which one it was.
 */
export async function deliverMessage(client: DaemonClient, sessionId: string, message: string): Promise<{ delivered: "steer" | "prompt"; failure?: string }> {
  const state = await client.call({ type: "get_state", sessionId });
  const running = (state.data as { isStreaming: boolean }).isStreaming;
  // Mid-turn the message is queued for the next model call; an idle session starts a new turn with it.
  // `streamingBehavior` covers a turn that starts between the state check and the prompt.
  const input = { sessionId, message, messageId: randomUUID(),
    ...(running ? { type: "steer" } : { type: "prompt", streamingBehavior: "steer" }) };
  const reply = await client.call(input).catch(error => {
    if (!client.server?.capabilities?.includes(HOSTED_INPUT_CAPABILITY)) throw error;
    const command = running ? "steer" : 'prompt with streamingBehavior "steer"';
    throw new Error(`${String(error)}. For a lookup-only retry, use the original ${command} with messageId ${input.messageId} and retryOnly true on session ${sessionId}.`, { cause: error });
  });
  // A Codex host says how it delivered (a turn can start or end between the check and the call).
  const said = reply.data as { delivered?: string; failure?: string } | undefined;
  const delivered = said?.delivered === "steer" || said?.delivered === "prompt" ? said.delivered : running ? "steer" : "prompt";
  return { delivered, ...(said?.failure ? { failure: said.failure } : {}) };
}

export const command: Subcommand = {
  usage: 'steer [--host <ssh-alias>] <session> "<message>"',
  options: {},
  async run({ positionals }, context) {
    const [ref, ...rest] = positionals;
    const message = rest.join(" ").trim();
    if (!ref || !message) throw new Error('steer needs a session and a message: pi-remote steer <session> "<message>"');
    const client = await context.connect();
    const session = await resolveSession(client, ref);
    const { delivered, failure } = await deliverMessage(client, session.sessionId, message);
    if (failure) {
      // The turn started and then failed on the host: say so instead of "started turn", and exit non-zero.
      context.stdout(context.json ? `${JSON.stringify({ sessionId: session.sessionId, delivered, failure })}\n` : "");
      context.stderr(`turn on ${session.sessionId.slice(0, 8)} failed: ${failure}\n`);
      return 1;
    }
    context.stdout(context.json ? `${JSON.stringify({ sessionId: session.sessionId, delivered })}\n` : `${delivered === "steer" ? "steered" : "started turn on"} ${session.sessionId.slice(0, 8)}\n`);
    return 0;
  },
};
