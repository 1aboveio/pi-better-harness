import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const sessionChatBundle = new URL("./session-chat.bundle.mjs", import.meta.url);

export function buildSessionChat({ write = false } = {}) {
  return build({
    entryPoints: [fileURLToPath(new URL("../web/session-chat.jsx", import.meta.url))],
    outfile: fileURLToPath(sessionChatBundle),
    bundle: true, format: "esm", platform: "browser", jsx: "automatic", minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "eof", write,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildSessionChat({ write: true });