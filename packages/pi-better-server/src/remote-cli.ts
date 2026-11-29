#!/usr/bin/env node
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { resolveAgent } from "./cli-args.ts";
import { remoteSessionsEnabled } from "./remote-feature.ts";
import type { Subcommand } from "./remote/context.ts";

/** Options every `pi-remote` subcommand accepts. */
const GLOBAL_OPTIONS = {
  agent: { type: "string" },
  host: { type: "string" },
  socket: { type: "string" },
  "remote-dir": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsOptionsConfig;

/** One module per subcommand; add a line here to register another (move, return, attach). */
const SUBCOMMANDS: Record<string, () => Promise<{ command: Subcommand }>> = {
  answer: () => import("./remote/answer.ts"),
  attach: () => import("./remote/attach.ts"),
  console: () => import("./remote/console.ts"),
  ls: () => import("./remote/ls.ts"),
  move: () => import("./remote/move.ts"),
  new: () => import("./remote/new.ts"),
  recover: () => import("./remote/recover.ts"),
  return: () => import("./remote/return.ts"),
  steer: () => import("./remote/steer.ts"),
  tail: () => import("./remote/tail.ts"),
};

async function usage(): Promise<string> {
  const lines = await Promise.all(Object.values(SUBCOMMANDS).map(async (load) => `  pi-remote ${(await load()).command.usage}`));
  return `Usage:\n${lines.join("\n")}\n\nOptions for every command:\n  --host <ssh-alias>   reach the daemon on another machine through an SSH-forwarded socket\n  --remote-dir <dir>   daemon server dir on that machine (default: registered runtime)\n  --agent <pi|codex>  Pi starts on demand; Codex uses its existing daemon\n  --socket <path>      daemon socket on this machine\n  --json               machine-readable output\n`;
}

/** The subcommand is the first positional once global options (and their values, like `--host r9`) are skipped. */
export function findCommandName(argv: string[]): string | undefined {
  const { tokens } = parseArgs({ args: argv, options: GLOBAL_OPTIONS, allowPositionals: true, strict: false, tokens: true });
  const first = tokens.find((token) => token.kind === "positional");
  return first?.kind === "positional" ? first.value : undefined;
}

export async function main(argv: string[]): Promise<number> {
  if (!remoteSessionsEnabled()) {
    process.stderr.write("pi-remote is disabled. Set PI_BETTER_SERVER_ENABLE_REMOTE=1 to enable remote sessions.\n");
    return 2;
  }
  const name = findCommandName(argv);
  if (!name || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(await usage());
    return name || argv.includes("--help") || argv.includes("-h") ? 0 : 2;
  }
  const load = SUBCOMMANDS[name];
  if (!load) {
    process.stderr.write(`Unknown command: ${name}\n${await usage()}`);
    return 2;
  }
  const { command } = await load();
  const { values, positionals } = parseArgs({ args: argv, options: { ...GLOBAL_OPTIONS, ...command.options }, allowPositionals: true });
  positionals.splice(positionals.indexOf(name), 1); // the subcommand name; a global option's value is never a positional
  let agent;
  try { agent = resolveAgent([], values.agent as string | undefined ?? process.env.PI_SERVER_AGENT); }
  catch (error) { process.stderr.write(`pi-remote: ${String(error)}\n`); return 2; }
  const abort = new AbortController();
  const stop = (): void => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const { createContext } = await import("./remote/context.ts");
  const context = createContext({
    agent,
    host: values.host as string | undefined,
    socket: values.socket as string | undefined,
    remoteDir: values["remote-dir"] as string | undefined,
    json: values.json === true,
    signal: abort.signal,
  });
  try {
    return await command.run({ values, positionals }, context);
  } catch (error) {
    process.stderr.write(`pi-remote: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await context.close();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = await main(process.argv.slice(2));
}
