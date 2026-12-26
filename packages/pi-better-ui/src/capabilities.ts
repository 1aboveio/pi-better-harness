import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { project } from "./view.ts";

const token = Type.String({ minLength: 1, maxLength: 128 });
export const capabilitiesSchema = Type.Object({
  namespace: Type.String({ pattern: "^mcp__[A-Za-z0-9_]+$" }),
  catalogStatus: Type.Union([Type.Literal("not_read"), Type.Literal("empty"), Type.Literal("denied"), Type.Literal("unavailable")],
    { description: "Use not_read for an overview. Only report denied for an explicit catalog access denial." }),
  groups: Type.Array(Type.Object({ label: token, tools: Type.Array(token, { minItems: 1, maxItems: 128 }) }, { additionalProperties: false }),
    { maxItems: 32, description: "Topics with tool IDs from describeNamespace(). Use [] for an ungrouped list." }),
}, { additionalProperties: false });

type Registry = Pick<ExtensionAPI, "getAllTools" | "getActiveTools">;

function advertised(pi: Registry, namespace: string) {
  const active = new Set(pi.getActiveTools());
  // Pi may shorten a tool ID before the end of its namespace.
  return pi.getAllTools().filter(tool => tool.sourceInfo.path === "builtin:mcp" &&
    tool.namespace?.name === namespace &&
    (tool.exposure === "codemode" || tool.exposure === "deferred" ||
      (tool.exposure === "direct" && active.has(tool.name))));
}

const titles = {
  not_read: "Advertised MCP tools | Data access unverified",
  empty: "No catalog entries returned | Advertised MCP tools",
  denied: "Catalog access denied | Advertised MCP tools",
  unavailable: "Catalog unavailable | Advertised MCP tools",
};

export function capabilities(pi: Registry, input: Static<typeof capabilitiesSchema>, view: string) {
  const { namespace, catalogStatus, groups } = input;
  const tools = advertised(pi, namespace);
  if (!tools.length) throw new Error("No visible tools for this MCP namespace. Check the connection and exact namespace with describeNamespace().");
  const names = new Set(tools.map(tool => tool.name));
  const prefix = `${namespace}__`;
  const topics = new Map<string, string>();
  for (const group of groups) {
    for (const id of group.tools) {
      const name = names.has(id) ? id : prefix + id;
      if (!names.has(name) || topics.has(name)) throw new Error("Use each ID from describeNamespace() once, or pass groups: [].");
      topics.set(name, group.label);
    }
  }
  const rows = tools.map(tool => ({
    id: tool.name, topic: topics.get(tool.name) ?? "Other",
    tool: tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name, description: tool.description,
  }));
  if (topics.size) rows.sort((a, b) => a.topic.localeCompare(b.topic));
  const projection = project({
    title: titles[catalogStatus],
    path: [], key: "id", columns: [
      ...(topics.size ? [{ field: "topic", label: "Topic" }] : []),
      { field: "tool", label: "Tool" }, { field: "description", label: "Description" },
    ],
  }, rows, { view, source: namespace, readAt: new Date().toISOString() });

  const available = () => {
    const current = new Map(advertised(pi, namespace).map(tool => [tool.name, tool]));
    return tools.every(tool => {
      const next = current.get(tool.name);
      return next && next.parameters === tool.parameters && next.description === tool.description;
    });
  };
  return { projection, available };
}