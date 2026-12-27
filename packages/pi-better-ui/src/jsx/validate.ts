import { limits } from "./limits.ts";
import { coordinate, type Attribute, type Frame, type ViewNode } from "./protocol.ts";

const html = new Set("main section article header footer div span p strong em small pre code h1 h2 h3 h4 ul ol li table caption thead tbody tr th td label button input select option textarea output meter hr br".split(" "));
const svg = new Set("svg g defs marker path line rect circle text title".split(" "));
const htmlVoid = new Set(["input", "hr", "br", "textarea"]);
const common = new Set(["title", "aria-label"]);
const svgNumbers = new Set("x y x1 y1 x2 y2 cx cy r rx ry width height strokeWidth refX refY markerWidth markerHeight opacity fontSize".split(" "));
const byTag: Record<string, string> = {
  svg: "width height viewBox", g: "transform", defs: "", marker: "id viewBox markerWidth markerHeight refX refY orient markerUnits",
  path: "d markerEnd markerStart transform", line: "x1 y1 x2 y2 markerEnd markerStart transform", rect: "x y width height rx ry transform",
  circle: "cx cy r transform", text: "x y textAnchor fontSize transform", title: "",
};
const svgPresentation = new Set(["fill", "stroke", "strokeWidth", "opacity"]);
const markerId = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const numberToken = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const numbers = new RegExp(numberToken, "g");
const pathTokens = new RegExp(`[AaCcHhLlMmQqSsTtVvZz]|${numberToken}`, "g");
const transformTokens = /(translate|scale|rotate)\(([^()]*)\)/g;

function tokens(value: string, pattern: RegExp): string[] | undefined {
  const result: string[] = [];
  let end = 0;
  for (const match of value.matchAll(pattern)) {
    if (!/^[ ,\t\n\r]*$/.test(value.slice(end, match.index)) || result.length >= 512) return;
    end = match.index + match[0].length;
    result.push(match[0]);
  }
  if (/^[ ,\t\n\r]*$/.test(value.slice(end))) return result;
}

function numericList(value: string): number[] | undefined {
  const list = tokens(value, numbers)?.map(Number);
  if (list?.every(coordinate)) return list;
}

function path(value: string): boolean {
  const list = tokens(value, pathTokens);
  if (!list || !/^[Mm]$/.test(list[0] ?? "")) return false;
  const arity: Record<string, number> = { a: 7, c: 6, h: 1, l: 2, m: 2, q: 4, s: 4, t: 2, v: 1, z: 0 };
  let i = 0;
  while (i < list.length) {
    const command = list[i++].toLowerCase();
    if (!Object.hasOwn(arity, command)) return false;
    const begin = i;
    while (i < list.length && coordinate(Number(list[i]))) i++;
    const count = i - begin;
    if (command === "z" ? count !== 0 : count === 0 || count % arity[command] !== 0) return false;
    if (command === "a") {
      for (let j = begin; j < i; j += 7) if (!/^[01]$/.test(list[j + 3]) || !/^[01]$/.test(list[j + 4])) return false;
    }
  }
  return true;
}

function transform(value: string): boolean {
  let end = 0;
  let count = 0;
  let scaleProduct = 1;
  for (const match of value.matchAll(transformTokens)) {
    if (++count > 4 || !/^[ ,\t\n\r]*$/.test(value.slice(end, match.index))) return false;
    end = match.index + match[0].length;
    const args = numericList(match[2]);
    if (!args || args.length === 0) return false;
    if (match[1] === "rotate") {
      if (args.length !== 1 && args.length !== 3) return false;
    } else if (args.length > 2) return false;
    if (match[1] === "scale") {
      if (args.some(arg => Math.abs(arg) < 1 / 16 || Math.abs(arg) > 16)) return false;
      scaleProduct *= Math.max(...args.map(arg => Math.max(Math.abs(arg), 1 / Math.abs(arg))));
    }
  }
  return count > 0 && scaleProduct <= 16 && /^[ ,\t\n\r]*$/.test(value.slice(end));
}

export function markerReference(value: string): string | undefined {
  return /^url\(#([A-Za-z][A-Za-z0-9_-]{0,39})\)$/.exec(value)?.[1];
}

function svgProp(tag: string, key: string, value: Attribute): boolean {
  if (!byTag[tag].split(" ").includes(key) && !svgPresentation.has(key)) return false;
  if (svgNumbers.has(key)) return coordinate(value);
  if (typeof value !== "string") return false;
  switch (key) {
    case "fill": case "stroke": return /^(?:none|currentColor|#[a-fA-F0-9]{3,8}|[A-Za-z]{1,24})$/.test(value);
    case "id": return markerId.test(value);
    case "d": return path(value);
    case "transform": return transform(value);
    case "orient": return value === "auto" || value === "auto-start-reverse" || !!numericList(value) && numericList(value)!.length === 1;
    case "viewBox": {
      const box = numericList(value);
      return !!box && box.length === 4 && box[2] >= 1 && box[3] >= 1;
    }
    case "markerUnits": return value === "strokeWidth" || value === "userSpaceOnUse";
    case "textAnchor": return ["start", "middle", "end"].includes(value);
    case "markerEnd": case "markerStart": return markerReference(value) !== undefined;
    default: return false;
  }
}

function htmlProp(tag: string, key: string, value: Attribute): boolean {
  if (tag === "button" && key === "data-pi-row") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (tag === "button" && key === "aria-pressed") return typeof value === "boolean";
  if (tag === "input" && key === "type") return typeof value === "string" && ["text", "search", "number", "range", "checkbox"].includes(value);
  if (key === "value" && ["input", "select", "option", "textarea", "meter"].includes(tag)) return typeof value === "string" || coordinate(value);
  if (["min", "max", "step"].includes(key) && ["input", "meter"].includes(tag)) return coordinate(value);
  if (key === "disabled" && ["button", "input", "select", "option", "textarea"].includes(tag) || key === "checked" && tag === "input") return typeof value === "boolean";
  return key === "placeholder" && ["input", "textarea"].includes(tag) && typeof value === "string";
}

function supportedEvent(node: ViewNode, event: string, insideSvg: boolean): boolean {
  if (event === "click") return node.tag !== "#" && !["defs", "marker", "title"].includes(node.tag);
  if (event === "input" || event === "change") return ["input", "textarea", "select"].includes(node.tag);
  return insideSvg && ["svg", "g", "path", "line", "rect", "circle", "text"].includes(node.tag) &&
    ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerenter", "pointerleave", "wheel"].includes(event);
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const ids = (value: unknown): value is number[] => Array.isArray(value) && value.length <= limits.nodes && value.every(id);
function invalid(): never { throw Error("invalid-patch"); }
function overLimit(): never { throw Error("limit"); }

type Entry = { node: ViewNode; scope?: number; bytes: number; marker?: string; references: string[] };

function validateNode(node: ViewNode, parent: ViewNode | undefined, scope: number | undefined, inMarker: boolean): Entry {
  const { tag } = node;
  const result: Entry = { node, scope, bytes: 64 + node.children.length * 16 + node.events.length * 16, references: [] };
  if (parent && htmlVoid.has(parent.tag)) invalid();
  if (tag === "#") {
    if (typeof node.text !== "string" || node.text.length > limits.text || Object.keys(node.props).length || node.events.length || node.children.length ||
        scope !== undefined && !["text", "title"].includes(parent?.tag ?? "")) invalid();
    result.bytes += (node.text?.length ?? 0) * 3;
    return result;
  }
  if (node.text !== undefined) invalid();
  if (scope !== undefined) {
    if (!svg.has(tag) || tag === "marker" && parent?.tag !== "defs" || parent?.tag === "defs" && tag !== "marker" ||
        parent && ["path", "line", "rect", "circle", "text", "title"].includes(parent.tag)) invalid();
  } else if (!html.has(tag)) invalid();
  if (inMarker && node.events.length || new Set(node.events).size !== node.events.length ||
      node.events.some(event => !supportedEvent(node, event, scope !== undefined))) invalid();
  if (Object.keys(node.props).length > 24) overLimit();
  for (const [prop, value] of Object.entries(node.props)) {
    result.bytes += prop.length + (typeof value === "string" ? value.length * 3 : 32);
    if (typeof value === "string" && value.length > limits.text) overLimit();
    if (common.has(prop) && typeof value === "string") continue;
    if (!(scope === undefined ? htmlProp(tag, prop, value) : svgProp(tag, prop, value))) invalid();
    if (prop === "id") result.marker = `${scope}:${value}`;
    if (prop === "markerStart" || prop === "markerEnd") {
      if (inMarker) invalid();
      result.references.push(`${scope}:${markerReference(String(value))}`);
    }
  }
  return result;
}

export function createProjection() {
  const entries = new Map<number, Entry>();
  const parents = new Map<number, number>();
  const markers = new Map<string, { definitions: number; references: number }>();
  let roots: number[] | undefined;
  let bytes = 0;
  let svgCount = 0;

  function apply(raw: string) {
    const frame: Frame = JSON.parse(raw);
    if (!record(frame) || Object.keys(frame).some(key => !["roots", "changed", "removed", "inspected"].includes(key)) ||
        (!roots || frame.roots !== undefined) && !ids(frame.roots) || !ids(frame.removed) || !Array.isArray(frame.changed) ||
        !Number.isSafeInteger(frame.inspected) || frame.inspected < 0 || frame.inspected > limits.nodes * 2) invalid();
    if (frame.changed.length > limits.nodes) overLimit();
    const removed = new Set(frame.removed);
    if (removed.size !== frame.removed.length) invalid();
    for (const key of removed) if (!entries.has(key)) invalid();
    const changed = new Map<number, ViewNode>();
    let count = entries.size - removed.size;
    for (const node of frame.changed) {
      if (!record(node) || !id(node.id) || typeof node.tag !== "string" || !record(node.props) || !Array.isArray(node.events) ||
          !ids(node.children) || changed.has(node.id) || removed.has(node.id) ||
          Object.keys(node).some(key => !["id", "tag", "text", "props", "events", "children"].includes(key))) invalid();
      const prior = entries.get(node.id);
      if (prior && prior.node.tag !== node.tag) invalid();
      if (!prior) count++;
      changed.set(node.id, node);
    }
    if (count > limits.nodes) overLimit();

    // Compare only the child lists supplied by the patch. Unchanged parents retain their edges.
    const unlinked = new Map<number, number>();
    const linked = new Map<number, number>();
    function edges(parent: number, before: number[], after: number[]) {
      if (before.length === after.length && before.every((key, index) => key === after[index])) return;
      const old = new Set(before);
      const next = new Set(after);
      if (next.size !== after.length) invalid();
      for (const key of before) if (!next.has(key)) unlinked.set(key, parent);
      for (const key of after) {
        if (old.has(key)) continue;
        if (linked.has(key)) invalid();
        linked.set(key, parent);
      }
    }
    if (frame.roots) edges(0, roots ?? [], frame.roots);
    for (const node of changed.values()) edges(node.id, entries.get(node.id)?.node.children ?? [], node.children);
    for (const key of removed) edges(key, entries.get(key)!.node.children, []);
    for (const [key] of unlinked) if (!linked.has(key) && !removed.has(key)) invalid();
    for (const key of removed) if (!unlinked.has(key) || linked.has(key)) invalid();
    for (const [key] of linked) {
      if (removed.has(key) || !changed.has(key) && !entries.has(key) || parents.has(key) && !unlinked.has(key)) invalid();
    }

    const parentOf = (key: number) => linked.get(key) ?? (unlinked.has(key) ? undefined : parents.get(key));
    const nodeOf = (key: number) => changed.get(key) ?? entries.get(key)?.node ?? invalid();
    const affected = new Set(changed.keys());
    // A move can change depth and marker ancestry for descendants. Sibling reorder has no edge changes.
    for (const key of linked.keys()) {
      const branch = [key];
      const visited = new Set<number>();
      for (const descendant of branch) {
        if (visited.has(descendant)) invalid();
        visited.add(descendant);
        affected.add(descendant);
        const node = nodeOf(descendant);
        for (const child of node.children) if (!linked.has(child)) branch.push(child);
      }
    }
    const updates = new Map<number, Entry>();
    for (const key of affected) {
      const node = nodeOf(key);
      let scope = node.tag === "svg" ? key : undefined;
      let inMarker = node.tag === "marker";
      let parent: ViewNode | undefined;
      for (let child = key, depth = 1; ; depth++) {
        const ancestor = parentOf(child);
        if (ancestor === undefined || removed.has(ancestor)) invalid();
        if (ancestor === 0) break;
        if (depth >= limits.depth) overLimit();
        const entry = nodeOf(ancestor);
        if (child === key) parent = entry;
        if (entry.tag === "svg") {
          if (scope !== undefined) invalid();
          scope = ancestor;
        }
        inMarker ||= entry.tag === "marker";
        child = ancestor;
      }
      const before = entries.get(key);
      if (before && before.scope !== scope) invalid();
      updates.set(key, validateNode(node, parent, scope, inMarker));
    }

    let nextBytes = bytes;
    let nextSvg = svgCount;
    const markerChanges = new Map<string, { definitions: number; references: number }>();
    function marker(name: string) {
      let counts = markerChanges.get(name);
      if (!counts) {
        counts = { ...(markers.get(name) ?? { definitions: 0, references: 0 }) };
        markerChanges.set(name, counts);
      }
      return counts;
    }
    function account(entry: Entry | undefined, sign: number) {
      if (!entry) return;
      nextBytes += sign * entry.bytes;
      if (entry.scope !== undefined && entry.node.tag !== "#") nextSvg += sign;
      if (entry.marker) marker(entry.marker).definitions += sign;
      for (const ref of entry.references) marker(ref).references += sign;
    }
    for (const key of removed) account(entries.get(key), -1);
    for (const [key, next] of updates) { account(entries.get(key), -1); account(next, 1); }
    if (nextBytes > limits.projectionBytes || nextSvg > limits.svgNodes) overLimit();
    for (const { definitions, references } of markerChanges.values()) if (definitions > 1 || references && definitions !== 1) invalid();

    const nodes = frame.changed.map(node => ({ node, before: entries.get(node.id)?.node, scope: updates.get(node.id)!.scope }));
    for (const key of removed) { entries.delete(key); parents.delete(key); }
    for (const [key, parent] of linked) parents.set(key, parent);
    for (const [key, entry] of updates) entries.set(key, entry);
    for (const [name, counts] of markerChanges) {
      if (counts.definitions || counts.references) markers.set(name, counts);
      else markers.delete(name);
    }
    if (frame.roots) roots = frame.roots;
    bytes = nextBytes;
    svgCount = nextSvg;
    return { roots: frame.roots, nodes, removed: frame.removed, guestInspected: frame.inspected, hostInspected: updates.size + removed.size };
  }
  return { apply, node: (key: number) => entries.get(key)?.node };
}
