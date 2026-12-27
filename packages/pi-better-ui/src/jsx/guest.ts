// This bundle is evaluated inside QuickJS. It has no host I/O or DOM references.
import { cancel, schedule, tasks } from "./guest-tasks.ts";
// @ts-expect-error The reconciler's private host config is version-pinned by the build.
import Reconciler from "react-reconciler";
// @ts-expect-error These are the matching reconciler's runtime constants.
import { ConcurrentRoot, DefaultEventPriority } from "react-reconciler/constants";
// @ts-expect-error The pinned React runtime is bundled into the guest.
import React from "react";
// @ts-expect-error Runtime entry point from the pinned React package.
import jsxRuntime from "react/jsx-runtime";
import { limits } from "./limits.ts";
import { events, validEvent, type EventName, type Frame, type ViewEvent, type ViewNode } from "./protocol.ts";

export { React as react, jsxRuntime };
type GuestNode = { id: number; tag: string; props: Record<string, unknown>; text?: string; children: GuestNode[]; hidden?: boolean };
type Parent = { children: GuestNode[] };
type Handler = (value: unknown) => void;
const stringify = JSON.stringify.bind(JSON);
const parse = JSON.parse.bind(JSON);
const noop = () => {};
const no = () => false;
const root: Parent = { children: [] };
const context = {};
let serial = 0;
let priority = 0;
let fault = false;
let created = 0;

function create(tag: string, props: GuestNode["props"], text?: string): GuestNode {
  if (++created > limits.nodes) throw Error("BETTER_UI_LIMIT");
  return { id: ++serial, tag, props, text, children: [] };
}
function remove(parent: Parent, child: GuestNode) {
  const index = parent.children.indexOf(child);
  if (index >= 0) parent.children.splice(index, 1);
}
function append(parent: Parent, child: GuestNode) {
  remove(parent, child);
  parent.children.push(child);
}
function insert(parent: Parent, child: GuestNode, before: GuestNode) {
  remove(parent, child);
  parent.children.splice(parent.children.indexOf(before), 0, child);
}

const renderer = Reconciler({
  rendererVersion: React.version, rendererPackageName: "pi-better-ui", isPrimaryRenderer: true,
  supportsMutation: true, supportsPersistence: false, supportsHydration: false,
  getRootHostContext: () => context, getChildHostContext: () => context, getPublicInstance: () => null,
  prepareForCommit: () => null, resetAfterCommit: noop, shouldSetTextContent: no,
  createInstance: (tag: string, props: GuestNode["props"]) => create(tag, props),
  createTextInstance: (text: string) => create("#", {}, text),
  appendInitialChild: append, appendChild: append, appendChildToContainer: append,
  removeChild: remove, removeChildFromContainer: remove, insertBefore: insert, insertInContainerBefore: insert,
  finalizeInitialChildren: no, commitUpdate: (node: GuestNode, _tag: string, _previous: unknown, props: GuestNode["props"]) => { node.props = props; },
  commitTextUpdate: (node: GuestNode, _previous: string, text: string) => { node.text = text; },
  clearContainer: (container: Parent) => { container.children.length = 0; },
  hideInstance: (node: GuestNode) => { node.hidden = true; },
  hideTextInstance: (node: GuestNode) => { node.hidden = true; },
  unhideInstance: (node: GuestNode) => { node.hidden = false; },
  unhideTextInstance: (node: GuestNode) => { node.hidden = false; },
  resetTextContent: noop, detachDeletedInstance: noop,
  scheduleTimeout: schedule, cancelTimeout: cancel, noTimeout: -1,
  getCurrentUpdatePriority: () => priority, setCurrentUpdatePriority: (value: number) => { priority = value; },
  resolveUpdatePriority: () => priority || DefaultEventPriority,
  shouldAttemptEagerTransition: no, maySuspendCommit: no, maySuspendCommitOnUpdate: no, maySuspendCommitInSyncRender: no,
  preloadInstance: () => true, startSuspendingCommit: noop, suspendInstance: noop, waitForCommitToBeReady: () => null,
  NotPendingTransition: null, HostTransitionContext: React.createContext(null),
  resetFormInstance: noop, resolveEventTimeStamp: () => Date.now(), resolveEventType: () => null,
});

let resourceFault = false;
function onError(error: unknown) {
  fault = true;
  resourceFault = error instanceof Error && /^(BETTER_UI_LIMIT|out of memory)$/.test(error.message);
}
const fiber = renderer.createContainer(root, ConcurrentRoot, null, false, null, "", onError, onError, noop, noop);
let previous = new Map<number, string>();
let handlers = new Map<number, Map<EventName, Handler>>();

export function flush() {
  for (let i = 0; i < limits.queue; i++) {
    renderer.flushSyncWork();
    renderer.flushPassiveEffects();
    if (fault) throw Error(resourceFault ? "BETTER_UI_LIMIT" : "BETTER_UI_RENDER");
    const next = tasks.entries().next();
    if (next.done) return;
    const [id, task] = next.value;
    tasks.delete(id);
    task();
  }
  throw Error("BETTER_UI_LIMIT");
}

export function capture() {
  const nodes = new Map<number, string>();
  const routes = new Map<number, Map<EventName, Handler>>();
  const frame: Frame = { roots: [], changed: [], removed: [] };
  let count = 0;
  function visit(node: GuestNode, depth: number): number {
    if (++count > limits.nodes || depth > limits.depth) throw Error("BETTER_UI_LIMIT");
    const row: ViewNode = { id: node.id, tag: node.tag, text: node.text,
      props: Object.create(null), events: [], children: [] };
    if (node.text !== undefined && node.text.length > limits.text) throw Error("BETTER_UI_LIMIT");
    const route = new Map<EventName, Handler>();
    for (const [key, value] of Object.entries(node.props)) {
      if (key === "children" || key === "ref" || value == null) continue;
      if (Object.hasOwn(events, key) && typeof value === "function") {
        const name = events[key as keyof typeof events];
        route.set(name, value as Handler);
        row.events.push(name);
      } else {
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw Error("BETTER_UI_RENDER");
        if (typeof value === "string" && value.length > limits.text) throw Error("BETTER_UI_LIMIT");
        if (typeof value === "number" && !Number.isFinite(value)) throw Error("BETTER_UI_RENDER");
        row.props[key] = value;
      }
    }
    if (route.size) routes.set(node.id, route);
    for (const child of node.children) if (!child.hidden) row.children.push(visit(child, depth + 1));
    const serialized = stringify(row);
    nodes.set(node.id, serialized);
    if (previous.get(node.id) !== serialized) frame.changed.push(row);
    return node.id;
  }
  for (const node of root.children) if (!node.hidden) frame.roots.push(visit(node, 1));
  for (const id of previous.keys()) if (!nodes.has(id)) frame.removed.push(id);
  const raw = stringify(frame);
  // The Worker enforces the UTF-8 budget before postMessage.
  if (raw.length > limits.frameBytes) throw Error("BETTER_UI_LIMIT");
  previous = nodes;
  handlers = routes;
  return raw;
}

export function mount(Component: (props: { data: unknown }) => unknown, rawData: string) {
  created = 0;
  renderer.updateContainerSync(React.createElement(Component, { data: parse(rawData) }), fiber, null, null);
}

export function dispatch(raw: string) {
  created = 0;
  if (raw.length > limits.eventBytes) throw Error("BETTER_UI_LIMIT");
  const event: ViewEvent = parse(raw);
  if (!validEvent(event)) throw Error("BETTER_UI_RENDER");
  const handler = handlers.get(event.id)?.get(event.name);
  if (handler) renderer.flushSyncFromReconciler(() => handler(event.value));
}
