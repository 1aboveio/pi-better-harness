import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const issues = process.argv[2] === "issues";
const holdForPair = !issues && process.env.UI_TEST_CASE === "concurrent";
const oversizedAnswer = process.env.UI_TEST_CASE === "oversized";
const ledgerFields = oversizedAnswer ? Array.from({ length: 64 }, (_, i) => "界".repeat(100) + i) : ["net", "posted"];
const pending = [];
const marker = "中段_81X";
const result = process.env.UI_TEST_CASE === "catalog-empty" ? { items: [] } : issues ? { nodes: [
  { number: 76, title: "Keyboard support", state: "open" },
  { number: 92, title: "Searchable issue list", state: "closed" },
] } : {
  items: Array.from({ length: 17 }, (_, i) => ({
    id: oversizedAnswer && i === 8 ? 92 : `d${i}`,
    name: i === 8 ? "Ledger" : i === 7 ? "Orders" : `Source ${i}`,
    question: i === 8 ? `Actual fees ${marker}` : i === 7 ? "Order fees" : "Available observations",
    unit: i === 8 ? "One posting" : i === 7 ? "One order" : "One event",
    basis: i === 8 ? "Charges minus refunds" : i === 7 ? "Order commission" : "Unknown",
    date: i === 8 ? "Posting date" : i === 7 ? "Transaction date" : "Unknown",
    description: "Discovery fixture with no real business records",
    capabilities: ["inspect"],
    fields: i === 8 ? ledgerFields : ["gross"],
    unused: "z".repeat(2400),
  })),
};

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", id, result: data }));
  if (method === "initialize") {
    send({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } });
  } else if (method === "tools/list") {
    send({ tools: [{ name: "list", description: issues ? "List synthetic issues" : "List the authorized synthetic dataset catalog", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } }] });
  } else if (method === "tools/call") {
    const text = JSON.stringify(result);
    appendFileSync(process.env.UI_TEST_TRACE, JSON.stringify({ kind: "mcp", source: process.argv[2], tool: params.name, bytes: Buffer.byteLength(text) }) + "\n");
    const error = { "catalog-denied": "Catalog access denied: insufficient_capability",
      "catalog-unavailable": "The catalog is temporarily unavailable" }[process.env.UI_TEST_CASE];
    const respond = () => error
      ? send({ isError: true, content: [{ type: "text", text: error }] })
      : send({ content: [{ type: "text", text }], ...(issues ? {} : { structuredContent: result }) });
    if (holdForPair) {
      // Neither request can finish before both have reached MCP.
      pending.push(respond);
      if (pending.length === 2) for (const reply of pending.splice(0)) reply();
    } else {
      respond();
    }
  } else {
    send({});
  }
}
