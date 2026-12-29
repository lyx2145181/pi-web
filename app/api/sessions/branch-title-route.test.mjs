import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./[id]/branch-title/route.ts");
const { BRANCH_ENTRY } = await jiti.import("../../../lib/branch-routes.ts");

const assistant = (text, stopReason = "stop") => ({
  role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 1,
});
const addUser = (manager, content) => manager.appendMessage({ role: "user", content, timestamp: 1 });

function fixture(t) {
  const manager = SessionManager.inMemory();
  const id = manager.getSessionId();
  addUser(manager, "ancestor question");
  const fork = manager.appendMessage(assistant("ancestor answer"));
  const target = manager.appendCustomEntry(BRANCH_ENTRY, { kind: "create", from: "root" });
  addUser(manager, "earlier route question");
  const unmarked = manager.appendMessage(assistant("earlier route answer"));
  addUser(manager, "target question");
  manager.appendMessage(assistant("intermediate tool narration", "toolUse"));
  manager.appendCustomEntry("extension", { secret: "extension data" });
  const savedPoint = manager.appendMessage(assistant("target answer"));
  manager.appendCustomEntry(BRANCH_ENTRY, { kind: "mark", entryId: savedPoint, name: "Existing saved point name" });
  addUser(manager, "later route question");
  manager.appendMessage(assistant("later route answer"));
  addUser(manager, "unfinished question");
  const active = () => {
    manager.branch(fork);
    const branch = manager.appendCustomEntry(BRANCH_ENTRY, { kind: "create", from: target });
    addUser(manager, "unrelated active branch");
    return branch;
  };
  const empty = active();
  const model = { provider: "fake", id: "current-model", reasoning: true, thinkingLevelMap: { off: null } };
  const requests = [];
  const session = {
    isAlive: () => true,
    inner: {
      sessionManager: manager,
      agent: {
        state: { model, thinkingLevel: "high", messages: [{ role: "user", content: "live agent context" }] },
        streamFunction: (model, context, options) => {
          requests.push({ model, context, options });
          return { result: async () => assistant("标题：新路线候选。") };
        },
      },
    },
  };
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[id, session]]);
  t.after(() => { globalThis.__piSessions = previous; });
  const post = (body, contentType = "application/json", sessionId = id) => POST(
    new Request(`http://localhost/api/sessions/${sessionId}/branch-title`, {
      method: "POST", headers: { "Content-Type": contentType }, body,
    }),
    { params: Promise.resolve({ id: sessionId }) },
  );
  return { post, manager, target, savedPoint, unmarked, empty, requests, model };
}

test("POST returns only an unsaved candidate from the selected branch's completed Q&A", async (t) => {
  const { post, manager, target, requests, model } = fixture(t);
  const before = structuredClone(manager.getEntries());
  const leaf = manager.getLeafId();

  const response = await post(JSON.stringify({ id: target }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: "新路线候选" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, model);
  assert.equal(requests[0].options.reasoning, "minimal");
  assert.deepEqual(requests[0].context.messages.map((message) => message.role), ["system", "user"]);
  assert.equal(requests[0].context.tools?.length ?? 0, 0);
  const prompt = JSON.stringify(requests[0].context.messages);
  assert.match(prompt, /earlier route answer.*target question.*target answer.*later route question/);
  assert.doesNotMatch(prompt, /ancestor|unrelated active branch|extension data|unfinished question|tool narration|live agent context/);
  assert.deepEqual(manager.getEntries(), before);
  assert.equal(manager.getLeafId(), leaf);
});

test("POST sends only the saved point's question and answer, without changing its name", async (t) => {
  const { post, manager, savedPoint, requests, model } = fixture(t);
  const before = structuredClone(manager.getEntries());
  const leaf = manager.getLeafId();

  const response = await post(JSON.stringify({ id: savedPoint }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: "新路线候选" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, model);
  assert.equal(requests[0].options.reasoning, "minimal");
  const prompt = JSON.stringify(requests[0].context.messages);
  assert.match(prompt, /target question.*target answer/);
  assert.match(prompt, /title for this saved point/);
  assert.doesNotMatch(prompt, /ancestor|earlier route|later route|unfinished question|tool narration|extension data|Existing saved point name|unrelated active branch|live agent context/);
  assert.deepEqual(manager.getEntries(), before);
  assert.equal(manager.getLeafId(), leaf);
});

test("POST refuses malformed input, unknown IDs, unmarked entries and empty branches without calling a model", async (t) => {
  const { post, target, unmarked, empty, requests } = fixture(t);
  for (const body of ["{", "null", "{}", '{"id":123}', '{"id":"  "}']) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal((await post(JSON.stringify({ id: target }), "text/plain")).status, 400);
  assert.equal((await post('{"id":"missing-branch"}')).status, 404);
  assert.equal((await post(JSON.stringify({ id: unmarked }))).status, 404);
  assert.equal((await post(JSON.stringify({ id: empty }))).status, 409);
  assert.equal((await post(JSON.stringify({ id: target }), "application/json", "missing-session")).status, 404);
  assert.equal(requests.length, 0);
});
