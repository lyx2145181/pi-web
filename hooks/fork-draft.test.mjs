import assert from "node:assert/strict";
import test from "node:test";
import { jiti, refusal, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

// A message's "New session" copies the branch up to that message, and the new
// session's composer starts with the message, as pi's /fork leaves it in the
// editor. The destination composer uses the route of the copied history,
// which need not be root or the route visible in the source session.

const { clearDraft, getDraft } = await jiti.import("@/lib/draft-store");

const DRAFT = { value: "Try it again", images: [{ data: "aW1n", mimeType: "image/png" }] };

async function fork(t, reply, newBranchId) {
  const destination = { id: "copy", cwd: "/project", path: "/copy.jsonl", name: "copy" };
  const targetKey = newBranchId ? `branch:copy:${newBranchId}` : "copy";
  // What the new session's composer finds as the switch happens.
  const events = [];
  t.after(() => {
    clearDraft("copy");
    clearDraft(targetKey);
  });
  const session = await renderSession(t, {
    session: { id: "source", cwd: "/project", path: "/source.jsonl", name: "source" },
    props: { onSessionForked: (id) => events.push(["switch", id, getDraft(targetKey)]) },
    server: { commands: { fork: reply } },
  });
  await session.hook.result.handleFork("entry-1", DRAFT);
  await session.step();
  const forks = session.commands().filter((command) => command.type === "fork");
  const notices = session.notices();
  await session.teardown();
  if (!events.length) return { events, forks, notices };

  const copy = await renderSession(t, {
    session: destination,
    server: { read: (sid) => sessionRead(sid, {
      ...(newBranchId ? { branchBook: { current: newBranchId, routes: [] } } : {}),
    }) },
  });
  const composerKey = copy.hook.result.composerDraftKey;
  assert.equal(composerKey, targetKey);
  return { events, forks, notices, composerDraft: getDraft(composerKey) };
}

test("a message's fork writes the message as the new session's draft before switching to it", async (t) => {
  const { events, forks, composerDraft } = await fork(t, () => ({ newSessionId: "copy" }));
  assert.deepEqual(forks, [{ sid: "source", type: "fork", entryId: "entry-1" }]);
  assert.deepEqual(events, [["switch", "copy", DRAFT]]);
  assert.deepEqual(composerDraft, DRAFT);
});

test("a copy retaining a child branch prefills the key read by its composer, not its root", async (t) => {
  const { events, composerDraft } = await fork(t, () => ({ newSessionId: "copy", newBranchId: "branch-b" }), "branch-b");
  assert.deepEqual(events, [["switch", "copy", DRAFT]]);
  assert.deepEqual(composerDraft, DRAFT);
  assert.equal(getDraft("copy"), null);
});

test("a cancelled fork writes no draft", async (t) => {
  const { events } = await fork(t, () => ({ cancelled: true, newSessionId: "copy" }));
  assert.deepEqual(events, []);
  assert.equal(getDraft("copy"), null);
});

test("a failed fork writes no draft and reports the error", async (t) => {
  t.mock.method(console, "error", () => {});
  const { events, notices } = await fork(t, () => refusal("Entry not found"));
  assert.deepEqual(events, []);
  assert.equal(getDraft("copy"), null);
  assert.deepEqual(notices, [{ type: "error", message: "Entry not found" }]);
});
