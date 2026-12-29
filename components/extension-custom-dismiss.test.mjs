import assert from "node:assert/strict";
import test from "node:test";
import { isFloatingCommandCard, listenForCardDismiss } from "./extension-custom-dismiss.ts";

test("only floating command cards can opt in, never tab, tool, or fallback", () => {
  const floating = { webCard: { placement: "float" } };
  assert.ok(isFloatingCommandCard(floating, true));
  assert.equal(isFloatingCommandCard(floating, false), false);
  assert.equal(isFloatingCommandCard({ webCard: { placement: "panel" } }, true), false);
  assert.equal(isFloatingCommandCard({ webCard: { toolCallId: "tool" } }, true), false);
  assert.equal(isFloatingCommandCard({}, false), false);
});

test("a drag, cancelled touch, or IME Escape cannot dismiss a floating command", () => {
  const doc = Object.assign(new EventTarget(), { querySelector: () => null, body: {} });
  doc.activeElement = doc.body;
  const backdrop = Object.assign(new EventTarget(), { ownerDocument: doc, contains: () => false });
  const calls = [];
  const dispose = listenForCardDismiss({ backdrop, onDismiss: reason => calls.push(reason) });
  const pointer = (type, clientX = 1) => backdrop.dispatchEvent(Object.assign(new Event(type), {
    pointerId: 1, isPrimary: true, button: 0, clientX, clientY: 1,
  }));
  const escape = (extra = {}) => doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape", ...extra }));
  pointer("pointerdown");
  pointer("pointermove", 40);
  pointer("pointerup");
  pointer("click");
  pointer("pointerdown");
  pointer("pointercancel");
  pointer("click");
  escape({ isComposing: true });
  escape({ repeat: true });
  assert.deepEqual(calls, []);
  pointer("pointerdown");
  pointer("pointerup");
  pointer("click");
  escape();
  dispose();
  escape();
  assert.deepEqual(calls, ["outside", "escape"]);
});
