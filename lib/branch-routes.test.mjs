import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildBranchBook, hiddenBy, prepareBranchAction, BRANCH_ENTRY } = await jiti.import("./branch-routes");
const { checkedBranchAction } = await jiti.import("./branch-command");

function example() {
  const sm = SessionManager.inMemory();
  const book = () => buildBranchBook(sm.getEntries(), sm.getLeafId());
  function act(action) {
    const { targetId, data } = prepareBranchAction(book(), action);
    if (targetId) sm.branch(targetId);
    return sm.appendCustomEntry(BRANCH_ENTRY, data);
  }
  function ask(text) {
    sm.appendMessage({ role: "user", content: text, timestamp: Date.now() });
    return sm.appendMessage({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() });
  }
  const path = () => sm.getBranch().filter(e => e.message?.role === "user").map(e => e.message.content);
  return { sm, book, act, ask, path };
}

test("a tip fork is distinct before either route has more messages, and both can continue", () => {
  const { book, ask, act, path, sm } = example();
  const a = ask("A");
  const plan = sm.appendCustomEntry("work-plan:v1", { text: "shared" });
  const side = act({ kind: "create" });
  assert.equal(book().current, side);
  assert.equal(book().routes[0].tipId, plan);
  assert.equal(book().routes[1].forkId, a);
  assert.deepEqual(book().routes[1].turns, []);
  act({ kind: "switch", id: "root" });
  ask("B");
  act({ kind: "switch", id: side });
  sm.appendCustomEntry("work-plan:v1", { text: "local" });
  ask("1");
  assert.deepEqual(path(), ["A", "1"]);
  act({ kind: "switch", id: "root" });
  assert.deepEqual(path(), ["A", "B"]);
  assert.equal(sm.getBranch().findLast(e => e.customType === "work-plan:v1").id, plan);
  assert.deepEqual(book().routes.map(r => r.turns.length), [2, 1]);
});

test("orders interleaved turns, handoffs and switches by SDK log position", () => {
  const { book, ask, act, sm } = example();
  const a = ask("A");
  const side = act({ kind: "create" });
  const handoff = sm.appendCustomMessageEntry("session-chat", "private text", true, { fromBranchId: "root" });
  assert.deepEqual(book().routes[1].turnOrders, []);
  assert.deepEqual(book().routes[1].handoffs, [{ order: 3, from: "root", at: 0 }]);
  const one = ask("1");
  const firstToRoot = act({ kind: "switch", id: "root" });
  const b = ask("B");
  const toSide = act({ kind: "switch", id: side });
  const toRoot = act({ kind: "switch", id: "root" });
  const againToSide = act({ kind: "switch", id: side });
  const againToRoot = act({ kind: "switch", id: "root" });
  const reply = sm.appendCustomMessageEntry("session-chat", "another private text", false, { fromBranchId: side });
  const order = id => sm.getEntries().findIndex(e => e.id === id);

  assert.deepEqual(book().routes.map(({ id, startOrder, turns, turnOrders, handoffs, switches }) => (
    { id, startOrder, turns, turnOrders, handoffs, switches }
  )), [
    { id: "root", startOrder: 0, turns: [a, b], turnOrders: [order(a), order(b)],
      handoffs: [{ order: order(reply), from: side, at: 2 }],
      switches: [{ order: order(firstToRoot), at: 1 }, { order: order(toRoot), at: 2 },
        { order: order(againToRoot), at: 2 }] },
    { id: side, startOrder: order(side), turns: [one], turnOrders: [order(one)],
      handoffs: [{ order: order(handoff), from: "root", at: 0 }],
      switches: [{ order: order(toSide), at: 1 }, { order: order(againToSide), at: 1 }] },
  ]);
  assert.equal(book().current, "root");
  assert.equal(book().previous, side);
});

test("ignores unsupported handoff evidence and switches, and counts only completed answers", () => {
  const { book, ask, act, sm } = example();
  ask("A");
  const side = act({ kind: "create" });
  sm.appendCustomEntry("session-chat", { fromBranchId: "root" });
  sm.appendCustomMessageEntry("other", "text", true, { fromBranchId: "root" });
  for (const details of [undefined, { fromBranchId: 1 }, { fromBranchId: side }, { fromBranchId: "missing" }]) {
    sm.appendCustomMessageEntry("session-chat", "text", true, details);
  }
  for (const from of [undefined, side, "missing"]) {
    sm.appendCustomEntry(BRANCH_ENTRY, { kind: "switch", from });
  }
  sm.appendCustomEntry(BRANCH_ENTRY, { kind: "star", id: side, value: true, from: "root" });
  for (const stopReason of ["error", "aborted", "toolUse", "stop"]) {
    sm.appendMessage({ role: "assistant", stopReason, content: [{ type: "text",
      text: stopReason === "stop" ? " " : "unfinished" }], timestamp: Date.now() });
  }
  const handoff = sm.appendCustomMessageEntry("session-chat", "text", true, { fromBranchId: "root" });
  const route = book().routes[1];
  assert.equal(route.tipId, handoff);
  assert.equal(route.star, true);
  assert.deepEqual(route.turns, []);
  assert.deepEqual(route.turnOrders, []);
  assert.equal(route.switches, undefined);
  assert.deepEqual(route.handoffs, [{ order: sm.getEntries().length - 1, from: "root", at: 0 }]);
});

test("legacy native routes retain their IDs and navigation without inferring events", () => {
  const { book, ask, sm } = example();
  const a = ask("A");
  ask("B");
  sm.branch(a);
  const fork = sm.appendMessage({ role: "user", content: "edited", timestamp: Date.now() });
  const result = book();
  assert.equal(result.current, fork);
  assert.equal(result.previous, null);
  assert.equal(result.nativeNavigation, true);
  assert.equal(result.routes[1].forkId, a);
  assert.equal(result.routes[1].startOrder, 4);
  assert.deepEqual(result.routes[1].turnOrders, []);
  assert.ok(result.routes.every(route => !route.handoffs && !route.switches));
});

test("a navigation hook starts an explicit route before its creation cursor", () => {
  const { book, ask, sm } = example();
  const a = ask("A");
  ask("B");
  sm.branch(a);
  const startId = sm.appendCustomEntry("navigation-hook", {});
  const id = sm.appendCustomEntry(BRANCH_ENTRY, { kind: "create", from: "root", startId });
  const route = book().routes[1];
  assert.equal(route.id, id);
  assert.equal(route.forkId, a);
  assert.equal(route.startOrder, 4);
  assert.equal(route.switches, undefined);
  assert.deepEqual(route.turnOrders, []);
});

test("moving the display trunk does not rewrite ancestry; hiding D preserves the shared C", () => {
  const { book, ask, act, path } = example();
  ask("A"); ask("B"); const c = ask("C"); const d = ask("D");
  act({ kind: "mark", entryId: c, name: "saved C" });
  const id = act({ kind: "create", entryId: c });
  ask("1"); ask("2"); ask("3");
  act({ kind: "star", id, value: true });
  act({ kind: "star", id: "root", value: true });
  act({ kind: "trunk", id });
  act({ kind: "hide", id: "root", value: true });
  assert.equal(hiddenBy(book(), "root", c), null);
  assert.equal(hiddenBy(book(), "root", d), "root");
  assert.equal(hiddenBy(book(), id), null);
  assert.throws(() => act({ kind: "hide", id, value: true }));
  assert.deepEqual(path(), ["A", "B", "C", "1", "2", "3"]);
  assert.ok(book().routes.every(r => r.star));
  act({ kind: "trunk", id: "root" });
  assert.equal(hiddenBy(book(), "root", d), null);
  act({ kind: "trunk", id });
  assert.equal(hiddenBy(book(), "root", d), "root", "same cut restores the hidden tail");
  act({ kind: "trunk", id: "root" });
  act({ kind: "switch", id: "root" });
  act({ kind: "trunk", id });
  assert.equal(hiddenBy(book(), "root", d), null, "the active continuation stays visible");
  assert.deepEqual(path(), ["A", "B", "C", "D"]);
  assert.equal(book().marks[0].entryId, c);
  assert.equal(book().previous, id);
});

test("only SDK settings can intervene between a session read and the first click", () => {
  const { ask, sm, act } = example();
  const expectedLeafId = ask("A");
  sm.appendThinkingLevelChange("off");
  const request = { expectedLeafId, action: { kind: "create" } };
  assert.equal(checkedBranchAction(sm, request).targetId, null);
  act(request.action);
  assert.throws(() => checkedBranchAction(sm, request), /leaf has changed/);
});
