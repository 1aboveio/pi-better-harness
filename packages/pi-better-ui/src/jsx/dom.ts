import { limits } from "./limits.ts";
import { validEvent, type EventName, type Pointer, type Value, type ViewEvent, type ViewNode } from "./protocol.ts";
import { markerReference, validatePatch } from "./validate.ts";

const SVG = "http://www.w3.org/2000/svg";
const svgAttributes: Record<string, string> = {
  markerEnd: "marker-end", markerStart: "marker-start", strokeWidth: "stroke-width", textAnchor: "text-anchor", fontSize: "font-size",
};
const pointerEvents = ["pointerdown", "pointerup", "pointermove", "pointercancel", "pointerenter", "pointerleave"];
type DomNode = { element: Node; listeners: Map<string, EventListener>; resetClick?: EventListener };
type Capture = { element: SVGGraphicsElement; id: number; cancel: (event?: Event) => void };
let nextInstance = 0;

function point(element: SVGGraphicsElement, event: MouseEvent) {
  const svg = element.ownerSVGElement ?? element;
  const parent = element.parentElement?.namespaceURI === SVG ? element.parentElement as unknown as SVGGraphicsElement : svg;
  const position = new DOMPoint(event.clientX, event.clientY);
  const rootMatrix = svg.getScreenCTM();
  const parentMatrix = parent.getScreenCTM();
  if (!rootMatrix || !parentMatrix) return;
  const { x, y } = position.matrixTransform(rootMatrix.inverse());
  const { x: parentX, y: parentY } = position.matrixTransform(parentMatrix.inverse());
  return { x, y, parentX, parentY };
}

function children(parent: Node, ordered: Node[]) {
  let current = parent.firstChild;
  for (const child of ordered) {
    if (current === child) current = current.nextSibling;
    else parent.insertBefore(child, current);
  }
  while (current) {
    const next = current.nextSibling;
    parent.removeChild(current);
    current = next;
  }
}

export function createDom(container: HTMLElement, enqueue: (event: ViewEvent) => boolean, pendingInput: (id: number) => boolean) {
  const prefix = `pi-better-ui-marker-${++nextInstance}-`;
  const dom = new Map<number, DomNode>();
  let nodes = new Map<number, ViewNode>();
  let scopes = new Map<number, number>();
  let capture: Capture | undefined;
  let cancelledPointer: number | undefined;
  const view = container.ownerDocument.defaultView;
  const document = container.ownerDocument;

  function release() {
    if (!capture) return;
    const { element, id, cancel } = capture;
    capture = undefined;
    element.removeEventListener("lostpointercapture", cancel);
    view?.removeEventListener("blur", cancel);
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
  }

  function listener(id: number, element: Element, name: EventName): EventListener {
    return event => {
      if (!event.isTrusted) return;
      if (name === "click" && (event as MouseEvent).detail > 0 && (event as PointerEvent).pointerId === cancelledPointer) {
        event.stopPropagation();
        return;
      }
      let value: Value = null;
      if (name === "input" || name === "change") {
        const input = element as HTMLInputElement;
        value = input.type === "checkbox" ? input.checked : input.value;
      } else if (pointerEvents.includes(name) || name === "wheel") {
        const graphic = element as SVGGraphicsElement;
        const mouse = event as PointerEvent;
        const coords = point(graphic, mouse);
        if (!coords) {
          if (name === "pointercancel" && capture?.id === mouse.pointerId) capture.cancel();
          return;
        }
        if (name === "wheel") {
          const { deltaX, deltaY, deltaMode } = event as WheelEvent;
          value = { ...coords, deltaX, deltaY, deltaMode };
        } else value = { ...coords, pointerId: mouse.pointerId, buttons: mouse.buttons, button: mouse.button };
      }
      const packet = { id, name, value };
      if (!validEvent(packet)) {
        if (name === "pointercancel" && capture?.id === (event as PointerEvent).pointerId) capture.cancel();
        return;
      }
      if (!enqueue(packet)) return;
      event.stopPropagation();
      if (name === "wheel") event.preventDefault();
      if (name === "pointerdown" && nodes.get(id)?.events.includes("pointercancel")) {
        const pointer = event as PointerEvent;
        const graphic = element as SVGGraphicsElement;
        if (capture) capture.cancel();
        try { graphic.setPointerCapture(pointer.pointerId); }
        catch { /* The browser can end the pointer before capture is acquired. */ }
        const cancel = (native?: Event) => {
          if (native?.type === "lostpointercapture" && (native as PointerEvent).pointerId !== pointer.pointerId) return;
          release();
          cancelledPointer = pointer.pointerId;
          const packet = { id, name: "pointercancel" as const, value: {
            ...(value as Pointer), button: -1, buttons: 0,
          } };
          if (validEvent(packet)) enqueue(packet);
        };
        capture = { element: graphic, id: pointer.pointerId, cancel };
        graphic.addEventListener("lostpointercapture", cancel);
        view?.addEventListener("blur", cancel);
      }
      if (name === "pointercancel") cancelledPointer = (event as PointerEvent).pointerId;
      if ((name === "pointerup" || name === "pointercancel") && capture?.id === (event as PointerEvent).pointerId) release();
    };
  }

  function detach(rendered: DomNode) {
    for (const [name, handler] of rendered.listeners) rendered.element.removeEventListener(name, handler);
    if (rendered.resetClick) rendered.element.removeEventListener("pointerdown", rendered.resetClick, true);
  }

  function control(node: ViewNode, element: Element) {
    if (!["input", "textarea", "select"].includes(node.tag) || pendingInput(node.id)) return;
    const input = element as HTMLInputElement;
    if (Object.hasOwn(node.props, "checked") && input.checked !== node.props.checked) input.checked = node.props.checked === true;
    if (!Object.hasOwn(node.props, "value")) return;
    const value = String(node.props.value);
    if (input.value === value) return;
    const selection = document.activeElement === input && typeof input.selectionStart === "number"
      ? [input.selectionStart, input.selectionEnd!, input.selectionDirection ?? "none"] as const : undefined;
    input.value = value;
    if (selection) input.setSelectionRange(Math.min(value.length, selection[0]), Math.min(value.length, selection[1]), selection[2]);
  }

  function update(node: ViewNode, before: ViewNode | undefined, rendered: DomNode, scope: number | undefined) {
    if (node.tag === "#") {
      if (before?.text !== node.text) rendered.element.nodeValue = node.text!;
      return;
    }
    const element = rendered.element as Element;
    const htmlControl = ["input", "textarea", "select"].includes(node.tag);
    const attribute = (key: string) => scope === undefined ? key : svgAttributes[key] ?? key;
    for (const key of Object.keys(before?.props ?? {})) if (!Object.hasOwn(node.props, key)) element.removeAttribute(attribute(key));
    for (const [key, value] of Object.entries(node.props)) {
      if (before?.props[key] === value || htmlControl && (key === "checked" || key === "value")) continue;
      const name = attribute(key);
      if (typeof value === "boolean") element.toggleAttribute(name, value);
      else if (key === "id") element.setAttribute(name, `${prefix}${scope}-${value}`);
      else if (key === "markerStart" || key === "markerEnd") element.setAttribute(name, `url(#${prefix}${scope}-${markerReference(String(value))})`);
      else element.setAttribute(name, String(value));
    }
    for (const [name, handler] of rendered.listeners) {
      if (node.events.includes(name as EventName)) continue;
      element.removeEventListener(name, handler);
      rendered.listeners.delete(name);
    }
    for (const name of node.events) {
      if (rendered.listeners.has(name)) continue;
      const handler = listener(node.id, element, name);
      rendered.listeners.set(name, handler);
      element.addEventListener(name, handler, { passive: name !== "wheel" });
    }
    if (capture?.element === element && !node.events.includes("pointercancel")) release();
  }

  return {
    accepts(event: ViewEvent) { return nodes.get(event.id)?.events.includes(event.name) === true; },
    apply(raw: string, inputId?: number) {
      const patch = validatePatch(raw, nodes);
      for (const [id, scope] of patch.scopes) {
        if (scopes.has(id) && scopes.get(id) !== scope) throw Error("invalid-patch");
      }
      for (const id of patch.removed) {
        const rendered = dom.get(id)!;
        const { element } = rendered;
        if (capture?.element === element) release();
        detach(rendered);
        element.parentNode?.removeChild(element);
        dom.delete(id);
      }
      for (const node of patch.changed) {
        let rendered = dom.get(node.id);
        const scope = patch.scopes.get(node.id);
        if (!rendered) {
          const element = node.tag === "#" ? document.createTextNode(node.text!) : scope !== undefined
            ? document.createElementNS(SVG, node.tag) : document.createElement(node.tag);
          if (node.tag === "button") (element as HTMLButtonElement).type = "button";
          rendered = { element, listeners: new Map() };
          if (node.tag === "svg") {
            (element as SVGSVGElement).style.touchAction = "none";
            (element as SVGSVGElement).style.userSelect = "none";
            const resetClick = (event: Event) => { if (event.isTrusted) cancelledPointer = undefined; };
            element.addEventListener("pointerdown", resetClick, true);
            rendered.resetClick = resetClick;
          }
          dom.set(node.id, rendered);
        }
        update(node, nodes.get(node.id), rendered, scope);
      }
      for (const node of patch.changed) {
        if (node.tag === "#") continue;
        if (node.children.length !== nodes.get(node.id)?.children.length || node.children.some((id, i) => nodes.get(node.id)?.children[i] !== id)) {
          children(dom.get(node.id)!.element, node.children.map(id => dom.get(id)!.element));
        }
      }
      children(container, patch.roots.map(id => dom.get(id)!.element));
      nodes = patch.nodes;
      scopes = patch.scopes;
      for (const id of new Set([...patch.changed.map(node => node.id), inputId])) {
        if (id !== undefined && nodes.has(id)) control(nodes.get(id)!, dom.get(id)!.element as Element);
      }
      return patch.changed.length;
    },
    clear() {
      release();
      cancelledPointer = undefined;
      for (const rendered of dom.values()) detach(rendered);
      dom.clear(); nodes.clear(); scopes.clear();
      container.replaceChildren();
    },
  };
}
