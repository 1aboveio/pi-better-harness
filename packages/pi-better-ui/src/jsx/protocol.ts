import { limits } from "./limits.ts";

export const events = {
  onClick: "click", onInput: "input", onChange: "change", onPointerDown: "pointerdown",
  onPointerMove: "pointermove", onPointerUp: "pointerup", onPointerCancel: "pointercancel",
  onPointerEnter: "pointerenter", onPointerLeave: "pointerleave", onWheel: "wheel",
} as const;
export type EventName = typeof events[keyof typeof events];
export const eventNames = new Set<string>(Object.values(events));
export type Attribute = string | number | boolean;
export type ViewNode = {
  id: number;
  tag: string;
  text?: string;
  props: Record<string, Attribute>;
  events: EventName[];
  children: number[];
};
export type Frame = { roots?: number[]; changed: ViewNode[]; removed: number[]; inspected: number };
export type Pointer = { x: number; y: number; parentX: number; parentY: number; pointerId: number; button: number; buttons: number };
export type Wheel = { x: number; y: number; parentX: number; parentY: number; deltaX: number; deltaY: number; deltaMode: number };
export type Value = null | string | boolean | Pointer | Wheel;
export type ViewEvent = { id: number; name: EventName; value: Value; gesture?: { id: number; phase: "begin" | "cancel" | "end" | "activate" } };

export function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limits.coords;
}

export function validEvent(event: ViewEvent): boolean {
  const { name, value, gesture } = event;
  if (!Number.isSafeInteger(event.id) || event.id < 1 || !eventNames.has(name)) return false;
  if (gesture !== undefined && (!gesture || !Number.isSafeInteger(gesture.id) || gesture.id < 1 ||
      !(gesture.phase === "begin" && name === "pointerdown" || gesture.phase === "cancel" && name === "pointercancel" ||
        gesture.phase === "end" && name === "pointerup" || gesture.phase === "activate" && name === "click"))) return false;
  if (name === "click") return value === null;
  if (name === "input" || name === "change") {
    return typeof value === "boolean" || typeof value === "string" && value.length <= limits.text;
  }
  if (!value || typeof value !== "object" || ![value.x, value.y, value.parentX, value.parentY].every(coordinate)) return false;
  if (name === "wheel") {
    return Object.keys(value).length === 7 && "deltaX" in value && coordinate(value.deltaX) && coordinate(value.deltaY) &&
      [0, 1, 2].includes(value.deltaMode);
  }
  return Object.keys(value).length === 7 && "pointerId" in value && Number.isSafeInteger(value.pointerId) && value.pointerId >= 0 &&
    Number.isInteger(value.button) && value.button >= -1 && value.button <= 5 && Number.isInteger(value.buttons) && value.buttons >= 0 && value.buttons <= 63;
}
