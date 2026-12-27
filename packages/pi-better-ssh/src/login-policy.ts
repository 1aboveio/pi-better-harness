import { Type } from "typebox";

export const userRequestedClose = Type.Optional(Type.Boolean({
  description: "Set true only when the user explicitly requested closing this connection. Never set for task cleanup.",
}));

export const keepInteractiveLogin = "Keep this interactive login open for reuse unless the user explicitly asks to disconnect. It expires 24 hours after creation.";

export function requireUserRequestedClose(requested?: boolean) {
  if (requested !== true) throw new Error(`SSH connection remains open. ${keepInteractiveLogin}`);
}