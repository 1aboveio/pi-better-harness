/** Pi 1.x may persist empty system frames at launch and when resuming. */
export function splitNativeFraming(messages) {
  const framing = [];
  const conversation = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (message.text !== "") throw new Error("Unexpected nonempty native system framing");
      framing.push(message);
      continue;
    }
    if (!["user", "assistant", "toolResult"].includes(message.role)) throw new Error(`Unexpected native conversation role: ${message.role}`);
    conversation.push(message);
  }
  return { framing, conversation };
}
