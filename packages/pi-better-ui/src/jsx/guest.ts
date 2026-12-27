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
import { events, validEvent, type EventName, type Frame, type Pointer, type ViewEvent, type ViewNode } from "./protocol.ts";

export { React as react, jsxRuntime };
type Parent = { children: GuestNode[]; id: 0 } | GuestNode;
type GuestNode = { id: number; tag: string; props: Record<string, unknown>; text?: string; children: GuestNode[]; parent?: Parent; hidden?: boolean };
type Handler = (value: unknown) => void;
const stringify = JSON.stringify.bind(JSON);
const parse = JSON.parse.bind(JSON);
const noop = () => {};
const no = () => false;
const root = { id: 0 as const, children: [] as GuestNode[] };
const dirty = new Set<Parent>();
const dirtyChildren = new Set<Parent>();
const context = {};
let serial = 0;
let priority = 0;
let fault = false;
let created = 0;

function create(tag: string, props: GuestNode["props"], text?: string): GuestNode {
  if (++created > limits.nodes) throw Error("BETTER_UI_LIMIT");
  return { id: ++serial, tag, props, text, children: [] };
}
function changedChildren(parent: Parent) {
  dirty.add(parent);
  dirtyChildren.add(parent);
}
function remove(parent: Parent, child: GuestNode) {
  const index = parent.children.indexOf(child);
  if (index < 0) return;
  parent.children.splice(index, 1);
  child.parent = undefined;
  changedChildren(parent);
}
function append(parent: Parent, child: GuestNode) {
  if (child.parent) remove(child.parent, child);
  parent.children.push(child);
  child.parent = parent;
  changedChildren(parent);
}
function insert(parent: Parent, child: GuestNode, before: GuestNode) {
  if (child.parent) remove(child.parent, child);
  parent.children.splice(parent.children.indexOf(before), 0, child);
  child.parent = parent;
  changedChildren(parent);
}
function updateProps(node: GuestNode, props: GuestNode["props"]) {
  const previous = node.props;
  node.props = props;
  const relevant = (key: string) => key !== "children" && key !== "ref";
  if (Object.keys(previous).some(key => relevant(key) && previous[key] !== props[key]) ||
      Object.keys(props).some(key => relevant(key) && props[key] !== previous[key])) dirty.add(node);
}
function hide(node: GuestNode, hidden: boolean) {
  node.hidden = hidden;
  if (node.parent) changedChildren(node.parent);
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
  finalizeInitialChildren: no, commitUpdate: (node: GuestNode, _tag: string, _previous: unknown, props: GuestNode["props"]) => updateProps(node, props),
  commitTextUpdate: (node: GuestNode, _previous: string, text: string) => { node.text = text; dirty.add(node); },
  clearContainer: (container: Parent) => {
    for (const child of container.children) child.parent = undefined;
    container.children.length = 0;
    changedChildren(container);
  },
  hideInstance: (node: GuestNode) => hide(node, true), hideTextInstance: (node: GuestNode) => hide(node, true),
  unhideInstance: (node: GuestNode) => hide(node, false), unhideTextInstance: (node: GuestNode) => hide(node, false),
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
const published = new Map<number, { node: GuestNode; children: number[]; serialized: string }>();
const handlers = new Map<number, Map<EventName, Handler>>();
let roots: number[] | undefined;
let captureRoute: { id: number; gesture: number; start: Pointer; cancel: Handler; retired: boolean } | undefined;
const completedGestures = new Set<number>();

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
  const frame: Frame = { changed: [], removed: [], inspected: 0 };
  const seen = new Set<number>();
  const possiblyRemoved = new Set<number>();
  function visible(node: GuestNode) {
    let current: Parent | undefined = node;
    for (let depth = 0; current && current !== root; depth++) {
      if (depth >= limits.depth) throw Error("BETTER_UI_LIMIT");
      const child = current as GuestNode;
      if (child.hidden || !child.parent) return false;
      current = child.parent;
    }
    return true;
  }
  function children(parent: Parent, before: number[], depth: number) {
    const ids = [];
    const retained = new Set<number>();
    for (const child of parent.children) {
      if (child.hidden) continue;
      ids.push(child.id);
      retained.add(child.id);
      if (!published.has(child.id)) visit(child, depth);
    }
    for (const id of before) if (!retained.has(id)) possiblyRemoved.add(id);
    return ids;
  }
  function visit(node: GuestNode, depth = 0) {
    if (seen.has(node.id)) return;
    if (depth >= limits.depth || ++frame.inspected > limits.nodes * 2) throw Error("BETTER_UI_LIMIT");
    seen.add(node.id);
    const before = published.get(node.id);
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
    if (route.size) handlers.set(node.id, route);
    else handlers.delete(node.id);
    row.children = before && !dirtyChildren.has(node) ? before.children : children(node, before?.children ?? [], depth + 1);
    const serialized = stringify(row);
    published.set(node.id, { node, children: row.children, serialized });
    if (before?.serialized !== serialized) frame.changed.push(row);
  }
  if (!roots || dirty.has(root)) {
    roots = children(root, roots ?? [], 0);
    frame.roots = roots;
  }
  for (const parent of dirty) if (parent !== root && visible(parent as GuestNode)) visit(parent as GuestNode);
  dirty.clear();
  dirtyChildren.clear();
  for (const id of possiblyRemoved) {
    const entry = published.get(id);
    if (!entry || visible(entry.node)) continue;
    if (++frame.inspected > limits.nodes * 2) throw Error("BETTER_UI_LIMIT");
    published.delete(id);
    handlers.delete(id);
    frame.removed.push(id);
    for (const child of entry.children) possiblyRemoved.add(child);
  }
  if (captureRoute && !handlers.get(captureRoute.id)?.has("pointercancel")) captureRoute.retired = true;
  if (published.size > limits.nodes) throw Error("BETTER_UI_LIMIT");
  const raw = stringify(frame);
  // The Worker enforces the UTF-8 budget before postMessage.
  if (raw.length > limits.frameBytes) throw Error("BETTER_UI_LIMIT");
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
  let { value } = event;
  const { gesture } = event;
  const routes = handlers.get(event.id);
  let handler = routes?.get(event.name);
  if (gesture?.phase === "activate") {
    if (!completedGestures.delete(gesture.id)) return;
  } else if (gesture) {
    const pointer = value as Pointer;
    if (gesture.phase === "begin") {
      const cancel = routes?.get("pointercancel");
      if (cancel) captureRoute = { id: event.id, gesture: gesture.id, start: { ...pointer }, cancel, retired: false };
    } else {
      const active = captureRoute;
      if (!active || active.gesture !== gesture.id || active.id !== event.id || active.start.pointerId !== pointer.pointerId) return;
      captureRoute = undefined;
      if (gesture.phase === "end" && !active.retired && handler) {
        // Capture outcomes only authorize activation for the same gesture, once.
        if (completedGestures.size >= limits.queue) completedGestures.delete(completedGestures.values().next().value!);
        completedGestures.add(gesture.id);
      } else {
        handler = routes?.get("pointercancel") ?? active.cancel;
        if (gesture.phase === "end") value = { ...active.start, button: -1, buttons: 0 };
      }
    }
  }
  if (handler) renderer.flushSyncFromReconciler(() => handler(value));
}
