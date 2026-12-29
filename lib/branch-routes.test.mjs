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
