import { limits } from "./limits.ts";
import { validEvent, type EventName, type Pointer, type Value, type ViewEvent, type ViewNode } from "./protocol.ts";
import { createProjection, markerReference } from "./validate.ts";

const SVG = "http://www.w3.org/2000/svg";
const svgAttributes: Record<string, string> = {
  markerEnd: "marker-end", markerStart: "marker-start", strokeWidth: "stroke-width", textAnchor: "text-anchor", fontSize: "font-size",
};
const pointerEvents = ["pointerdown", "pointerup", "pointermove", "pointercancel", "pointerenter", "pointerleave"];
type DomNode = { element: Node; listeners: Map<string, EventListener> };
type Capture = { node: number; gesture: number; element: SVGGraphicsElement; start: Pointer; retired: boolean };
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

function children(parent: Element, ordered: Node[], changed: (parent: Element) => void) {
  let current = parent.firstChild;
  let inserted = false;
  for (const child of ordered) {
    if (current === child) current = current.nextSibling;
    else {
      const previous = child.parentElement;
      if (previous && previous !== parent) changed(previous);
      parent.insertBefore(child, current);
      inserted = true;
    }
  }
  if (inserted || current) changed(parent);
  while (current) {
    const next = current.nextSibling;
    parent.removeChild(current);
    current = next;
  }
}

export function createDom(container: HTMLElement, enqueue: (event: ViewEvent) => boolean, pendingInput: (id: number) => boolean) {
  const prefix = `pi-better-ui-marker-${++nextInstance}-`;
  const dom = new Map<number, DomNode>();
  const selectIds = new WeakMap<Element, number>();
  let projection = createProjection();
  let capture: Capture | undefined;
  let nextGesture = 0;
  const pendingActivations = new Map<number, number>();
  const cancelledPointers = new Set<number>();
  const view = container.ownerDocument.defaultView;
  const document = container.ownerDocument;

  function release() {
    if (!capture) return;
    const { element, start } = capture;
    capture = undefined;
    element.removeEventListener("lostpointercapture", captureLost);
    view?.removeEventListener("blur", cancelCapture);
    document.removeEventListener("pointerup", pointerFinished, true);
    document.removeEventListener("pointercancel", pointerFinished, true);
    if (element.hasPointerCapture(start.pointerId)) element.releasePointerCapture(start.pointerId);
  }

  function cancelCapture() {
    if (!capture) return;
    const { node, gesture, start } = capture;
    release();
    rememberCancelled(start.pointerId);
    enqueue({ id: node, name: "pointercancel", gesture: { id: gesture, phase: "cancel" }, value: { ...start, button: -1, buttons: 0 } });
  }

  function rememberCancelled(pointerId: number) {
    pendingActivations.delete(pointerId);
    if (cancelledPointers.size >= limits.queue) cancelledPointers.delete(cancelledPointers.values().next().value!);
    cancelledPointers.add(pointerId);
  }

  function resetPointer(event: PointerEvent) {
    if (!event.isTrusted) return;
    const { pointerId } = event;
    pendingActivations.delete(pointerId);
    cancelledPointers.delete(pointerId);
  }

  function captureLost(event: Event) {
    const { pointerId } = event as PointerEvent;
    if (event.isTrusted && capture?.start.pointerId === pointerId && !capture.element.hasPointerCapture(pointerId)) cancelCapture();
  }

  function pointerFinished(event: PointerEvent) {
    const active = capture;
    if (!event.isTrusted || !active || active.start.pointerId !== event.pointerId) return;
    if (active.retired || !active.element.contains(event.target as Node) ||
        !projection.node(active.node)?.events.includes(event.type as EventName)) cancelCapture();
  }

  function retireCapture(element: Node) {
    if (capture?.element !== element || capture.retired) return;
    capture.retired = true;
    // The gesture keeps its original VM cancellation route until the pointer ends,
    // even when the DOM target or its handler disappears during pointer-down.
    element.removeEventListener("lostpointercapture", captureLost);
    if (capture.element.hasPointerCapture(capture.start.pointerId)) capture.element.releasePointerCapture(capture.start.pointerId);
  }

  function listener(id: number, element: Element, name: EventName): EventListener {
    return event => {
      if (!event.isTrusted) return;
      const pointerId = (event as PointerEvent).pointerId;
      if (cancelledPointers.has(pointerId) && (name === "pointerup" || name === "pointercancel" ||
          name === "pointermove" && (event as PointerEvent).buttons !== 0 || name === "click" && (event as MouseEvent).detail > 0)) {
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
          if ((name === "pointercancel" || name === "pointerup") && capture?.start.pointerId === mouse.pointerId) cancelCapture();
          return;
        }
        if (name === "wheel") {
          const { deltaX, deltaY, deltaMode } = event as WheelEvent;
          value = { ...coords, deltaX, deltaY, deltaMode };
        } else value = { ...coords, pointerId: mouse.pointerId, buttons: mouse.buttons, button: mouse.button };
      }
      const packet: ViewEvent = { id, name, value };
      if (!validEvent(packet)) {
        if ((name === "pointercancel" || name === "pointerup") && capture?.start.pointerId === (event as PointerEvent).pointerId) cancelCapture();
        return;
      }
      const begin = name === "pointerdown" && projection.node(id)?.events.includes("pointercancel");
      const active = capture;
      if (begin) {
        cancelCapture();
        cancelledPointers.delete(pointerId);
        packet.gesture = { id: ++nextGesture, phase: "begin" };
      } else if ((name === "pointerup" || name === "pointercancel") && active?.node === id && active.start.pointerId === pointerId) {
        release();
        packet.gesture = { id: active.gesture, phase: name === "pointerup" ? "end" : "cancel" };
      } else if (name === "click" && (event as MouseEvent).detail > 0) {
        const gesture = pendingActivations.get(pointerId);
        if (gesture !== undefined) {
          pendingActivations.delete(pointerId);
          packet.gesture = { id: gesture, phase: "activate" };
        }
      }
      if (!enqueue(packet)) return;
      event.stopPropagation();
      if (name === "wheel") event.preventDefault();
      if (packet.gesture?.phase === "begin") {
        const start = value as Pointer;
        const graphic = element as SVGGraphicsElement;
        capture = { element: graphic, node: id, gesture: packet.gesture.id, start, retired: false };
        try { graphic.setPointerCapture(start.pointerId); }
        catch { cancelCapture(); return; }
        graphic.addEventListener("lostpointercapture", captureLost);
        view?.addEventListener("blur", cancelCapture);
        document.addEventListener("pointerup", pointerFinished, true);
        document.addEventListener("pointercancel", pointerFinished, true);
      }
      if (packet.gesture?.phase === "end") {
        // Native click may already be dispatched before the VM decides whether this up cancels.
        if (pendingActivations.size >= limits.queue) pendingActivations.delete(pendingActivations.keys().next().value!);
        pendingActivations.set(pointerId, packet.gesture.id);
      }
      if (name === "pointercancel") rememberCancelled(pointerId);
    };
  }

  function detach(rendered: DomNode) {
    for (const [name, handler] of rendered.listeners) rendered.element.removeEventListener(name, handler);
  }

  function control(node: ViewNode, element: Element) {
    if (!["input", "textarea", "select"].includes(node.tag) || pendingInput(node.id)) return;
    const input = element as HTMLInputElement;
    if (Object.hasOwn(node.props, "checked") && input.checked !== node.props.checked) input.checked = node.props.checked === true;
    if (!Object.hasOwn(node.props, "value")) return;
    const value = String(node.props.value);
    if (node.tag === "select") {
      const select = element as HTMLSelectElement;
      // With no selection, the native value is also the empty string.
      if (select.selectedIndex === -1 || select.value !== value) select.value = value;
      return;
    }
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
      if (typeof value === "boolean" && key !== "aria-pressed") element.toggleAttribute(name, value);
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
    if (!node.events.includes("pointercancel")) retireCapture(element);
  }

  return {
    accepts(event: ViewEvent) {
      const registered = projection.node(event.id)?.events;
      // Terminal gesture packets are matched in QuickJS against its single admitted capture.
      const phase = event.gesture?.phase;
      return phase === "cancel" || phase === "end" ||
        registered?.includes(event.name) === true && (phase !== "begin" || registered.includes("pointercancel"));
    },
    apply(raw: string, inputId?: number) {
      const patch = projection.apply(raw);
      const controls = new Set<number>();
      if (inputId !== undefined) controls.add(inputId);
      // Native option edits can change selection even when the select itself is absent from the patch.
      const markSelect = (element: Element | null) => {
        const select = element?.closest("select");
        const id = select ? selectIds.get(select) : undefined;
        if (id !== undefined) controls.add(id);
      };
      for (const id of patch.removed) {
        const rendered = dom.get(id)!;
        const { element } = rendered;
        markSelect(element.parentElement);
        retireCapture(element);
        detach(rendered);
        element.parentNode?.removeChild(element);
        dom.delete(id);
      }
      for (const { node, before, scope } of patch.nodes) {
        let rendered = dom.get(node.id);
        if (!rendered) {
          const element = node.tag === "#" ? document.createTextNode(node.text!) : scope !== undefined
            ? document.createElementNS(SVG, node.tag) : document.createElement(node.tag);
          if (node.tag === "button") (element as HTMLButtonElement).type = "button";
          if (node.tag === "select") selectIds.set(element as Element, node.id);
          rendered = { element, listeners: new Map() };
          if (node.tag === "svg") {
            (element as SVGSVGElement).style.touchAction = "none";
            (element as SVGSVGElement).style.userSelect = "none";
          }
          dom.set(node.id, rendered);
        }
        controls.add(node.id);
        update(node, before, rendered, scope);
        if (node.tag === "option" && before?.props.value !== node.props.value) {
          markSelect(rendered.element.parentElement);
        } else if (node.tag === "#" && before?.text !== node.text) {
          const option = rendered.element.parentElement?.closest("option");
          if (option && !option.hasAttribute("value")) markSelect(option.parentElement);
        }
      }
      for (const { node, before } of patch.nodes) {
        if (node.tag === "#") continue;
        if (node.children.length !== before?.children.length || node.children.some((id, i) => before.children[i] !== id)) {
          children(dom.get(node.id)!.element as Element, node.children.map(id => dom.get(id)!.element), markSelect);
        }
      }
      if (patch.roots) {
        container.addEventListener("pointerdown", resetPointer, true);
        children(container, patch.roots.map(id => dom.get(id)!.element), markSelect);
      }
      for (const id of controls) {
        const node = projection.node(id);
        if (node) control(node, dom.get(node.id)!.element as Element);
      }
      return { changed: patch.nodes.length, guestInspected: patch.guestInspected, hostInspected: patch.hostInspected };
    },
    clear() {
      release();
      container.removeEventListener("pointerdown", resetPointer, true);
      pendingActivations.clear();
      cancelledPointers.clear();
      for (const rendered of dom.values()) detach(rendered);
      dom.clear();
      projection = createProjection();
      container.replaceChildren();
    },
  };
}
