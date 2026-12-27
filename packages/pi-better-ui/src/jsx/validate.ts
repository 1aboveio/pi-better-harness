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
const invalid = () => { throw Error("invalid-patch"); };
const overLimit = () => { throw Error("limit"); };

export function validatePatch(raw: string, previous: Map<number, ViewNode>) {
  const frame: Frame = JSON.parse(raw);
  if (!record(frame) || Object.keys(frame).length !== 3 || !ids(frame.roots) || !ids(frame.removed) || !Array.isArray(frame.changed)) invalid();
  if (frame.changed.length > limits.nodes) overLimit();
  const nodes = new Map(previous);
  for (const remove of frame.removed) if (!nodes.delete(remove)) invalid();
  const changed = new Set<number>();
  for (const node of frame.changed) {
    if (!record(node) || !id(node.id) || typeof node.tag !== "string" || !record(node.props) || !Array.isArray(node.events) ||
        !ids(node.children) || changed.has(node.id) || previous.has(node.id) && (!nodes.has(node.id) || previous.get(node.id)!.tag !== node.tag) ||
        Object.keys(node).some(key => !["id", "tag", "text", "props", "events", "children"].includes(key))) invalid();
    changed.add(node.id);
    nodes.set(node.id, node);
  }
  if (nodes.size > limits.nodes) overLimit();

  const visited = new Set<number>();
  const scopes = new Map<number, number>();
  const markers = new Set<string>();
  const references: string[] = [];
  let svgNodes = 0;
  let projectionSize = 0;
  function visit(key: number, depth: number, parent?: ViewNode, scope?: number, inMarker = false) {
    if (depth > limits.depth) overLimit();
    const node = nodes.get(key) ?? invalid();
    if (visited.has(key)) invalid();
    visited.add(key);
    projectionSize += 64 + (node.text?.length ?? 0) * 3 + node.children.length * 16 + node.events.length * 16;
    if (node.tag === "#") {
      if (typeof node.text !== "string" || node.text.length > limits.text || Object.keys(node.props).length || node.events.length || node.children.length ||
          scope !== undefined && !["text", "title"].includes(parent?.tag ?? "")) invalid();
      return;
    }
    if (node.text !== undefined || parent && htmlVoid.has(parent.tag)) invalid();
    if (node.tag === "svg") {
      if (scope !== undefined) invalid();
      scope = key;
    }
    if (scope !== undefined) {
      if (!svg.has(node.tag) || node.tag === "marker" && parent?.tag !== "defs" ||
          parent?.tag === "defs" && node.tag !== "marker" || parent && ["path", "line", "rect", "circle", "text", "title"].includes(parent.tag)) invalid();
      if (++svgNodes > limits.svgNodes) overLimit();
      if (node.tag === "marker") inMarker = true;
      scopes.set(key, scope);
    } else if (!html.has(node.tag)) invalid();
    if (inMarker && node.events.length || new Set(node.events).size !== node.events.length ||
        node.events.some(event => !supportedEvent(node, event, scope !== undefined))) invalid();
    if (Object.keys(node.props).length > 24) overLimit();
    for (const [prop, value] of Object.entries(node.props)) {
      projectionSize += prop.length + (typeof value === "string" ? value.length * 3 : 32);
      if (typeof value === "string" && value.length > limits.text) overLimit();
      if (common.has(prop) && typeof value === "string") continue;
      if (!(scope === undefined ? htmlProp(node.tag, prop, value) : svgProp(node.tag, prop, value))) invalid();
      if (prop === "id") {
        const name = `${scope}:${value}`;
        if (markers.has(name)) invalid();
        markers.add(name);
      }
      if (prop === "markerStart" || prop === "markerEnd") {
        if (inMarker) invalid();
        references.push(`${scope}:${markerReference(String(value))}`);
      }
    }
    for (const child of node.children) visit(child, depth + 1, node, scope, inMarker);
  }
  for (const key of frame.roots) visit(key, 1);
  if (projectionSize > limits.projectionBytes) overLimit();
  if (visited.size !== nodes.size || references.some(name => !markers.has(name))) invalid();
  return { ...frame, nodes, scopes };
}
