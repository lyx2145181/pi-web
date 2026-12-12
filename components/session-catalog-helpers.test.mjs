import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mergeCatalogRow, checkCatalogActivity } = await jiti.import("./session-catalog-helpers.ts");

function row(overrides = {}) {
  return {
    path: "/s.jsonl", id: "s1", cwd: "/p", created: "2026-01-01", modified: "2026-01-02",
    messageCount: 0, firstMessage: "", transient: false, ...overrides,
  };
}

test("a hydrated row clears the pending marker the first paint set", () => {
  // The catalogue omits detailsPending once details arrive, so a plain spread
  // would leave the selected session marked pending forever.
  const pending = row({ detailsPending: true, messageCount: 0, firstMessage: "" });
  const hydrated = row({ messageCount: 12, firstMessage: "real first message" });
  const merged = mergeCatalogRow(pending, hydrated);
  assert.equal(merged.detailsPending, undefined);
  assert.equal(merged.messageCount, 12);
  assert.equal(merged.firstMessage, "real first message");
});

test("dropped optional keys are cleared, not inherited", () => {
  const current = row({
    relation: { kind: "fork" },
    branch: "feature/x",
    isWorktree: true,
  });
  const merged = mergeCatalogRow(current, row());
  assert.equal(merged.relation, undefined);
  assert.equal(merged.branch, undefined);
  assert.equal(merged.isWorktree, undefined);
});

test("a locally applied title survives until the catalogue carries it", () => {
  // AppShell writes an auto-generated name onto the selected session before the
  // next listing has picked it up off disk.
  const named = row({ name: "auto-generated title" });
  const merged = mergeCatalogRow(named, row());
  assert.equal(merged.name, "auto-generated title");
  // ...and the catalogue wins once it does carry one.
  assert.equal(mergeCatalogRow(named, row({ name: "renamed on disk" })).name, "renamed on disk");
});

test("values the catalogue does carry always win", () => {
  const merged = mergeCatalogRow(row({ modified: "2026-01-02", messageCount: 1 }), row({ modified: "2026-06-01", messageCount: 99, relation: { kind: "subagent", parentSessionId: "p1" } }));
  assert.equal(merged.modified, "2026-06-01");
  assert.equal(merged.messageCount, 99);
  assert.deepEqual(merged.relation, { kind: "subagent", parentSessionId: "p1" });
});

test("a persisted row clears the transient flag of a fresh session", () => {
  // After a fresh session's first run the sidebar's reload carries its file on
  // disk; that row is what turns on title generation for the selected session.
  const merged = mergeCatalogRow(row({ transient: true, path: "" }), row({ messageCount: 2 }));
  assert.equal(merged.transient, false);
  assert.equal(merged.path, "/s.jsonl");
});

function catalogActivity() {
  let state = { checkedAfterInitialLoad: false, deferredCompletion: false };
  return ({
    loading = false,
    running = [],
    started = [],
    listed = [],
    completed = false,
  } = {}) => {
    const { shouldReload, next } = checkCatalogActivity(state, {
      loading,
      hasBackgroundCompletion: completed,
      runningSessionIds: new Set(running),
      newlyRunningSessionIds: started,
      listedSessionIds: new Set(listed),
    });
    state = next;
    return shouldReload;
  };
}

test("a background run that starts and finishes before the summary lands leaves one deferred reload", () => {
  const check = catalogActivity();
  // Two running polls and a second completion arrive while the summary is pending.
  assert.equal(check({ loading: true, running: ["A", "B"], started: ["A", "B"] }), false);
  assert.equal(check({ loading: true, running: ["B"], completed: true }), false);
  assert.equal(check({ loading: true, completed: true }), false);
  assert.equal(check({ loading: true }), false);
  // A may already have a row, but its last activity can still be stale. B is gone
  // from the running set, so rechecking just that set could miss both completions.
  assert.equal(check({ listed: ["A"] }), true);
  assert.equal(check({ listed: ["A", "B"] }), false);
  assert.equal(check({ listed: ["A", "B"], completed: true }), true);
});

test("the first summary checks all still-running IDs once; later checks only consider new runs", () => {
  for (const listed of [["A"], ["B"]]) {
    const check = catalogActivity();
    assert.equal(check({ loading: true, running: ["A"], started: ["A"] }), false);
    assert.equal(check({ running: ["A"], listed }), !listed.includes("A"));
    assert.equal(check({ running: ["A"], listed }), false);
    assert.equal(check({ running: ["A", "C"], started: ["C"], listed }), true);
    assert.equal(check({ running: ["A", "B", "C"], started: ["B"], listed: ["A", "B", "C"] }), false);
  }
});
