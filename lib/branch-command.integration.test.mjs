import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { AgentSessionWrapper } = await jiti.import("./agent-session-wrapper.ts");
const { BRANCH_ENTRY } = await jiti.import("./branch-routes.ts");
const { layoutBranches } = await jiti.import("./branch-layout.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { POST } = await jiti.import("../app/api/agent/[id]/route.ts");
const { GET } = await jiti.import("../app/api/sessions/[id]/route.ts");

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-branch-command-"));
  const agentDir = join(cwd, "agent");
  const faux = fauxProvider({ models: [{ id: "branch-test" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const beforeTree = [];
  let onTree = () => undefined;
  const extension = (pi) => pi.on("session_before_tree", (event, ctx) => {
    beforeTree.push(event.preparation.targetId);
    return onTree(event, ctx);
  });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: [extension], noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true });
  await resourceLoader.reload();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({ role: "user", content: "first question", timestamp: 1 });
  const forkId = manager.appendMessage(fauxAssistantMessage([fauxText("first answer")]));
  manager.appendMessage({ role: "user", content: "main follow-up", timestamp: 2 });
  manager.appendMessage(fauxAssistantMessage([fauxText("main answer")]));
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("branch-test"), sessionManager: manager, settingsManager, resourceLoader });
  const wrapper = new AgentSessionWrapper(session);
  const id = manager.getSessionId();
  const file = manager.getSessionFile();
  const registry = globalThis.__piSessions ??= new Map();
  registry.set(id, wrapper);
  cacheSessionPath(id, file);
  t.after(async () => {
    registry.delete(id);
    await wrapper.shutdown();
    await rm(cwd, { recursive: true, force: true });
  });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const mainTip = manager.getLeafId();
  const params = { params: Promise.resolve({ id }) };
  const post = (body) => POST(new Request(`http://localhost/api/agent/${id}`, { method: "POST", body: JSON.stringify(body) }), params);
  const act = (action, expectedLeafId = manager.getLeafId()) => post({ type: "branch_action", action, expectedLeafId });
  const get = () => GET(new Request(`http://localhost/api/sessions/${id}?tree=summary`), params);
  return { wrapper, session, faux, manager, file, forkId, mainTip, act, post, get, beforeTree, unmount: () => registry.delete(id), setBeforeTree: (hook) => { onTree = hook; } };
}

async function ok(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

test("a message fork reports the copied route for the destination composer", async (t) => {
  const f = await setup(t);
  const branchId = (await ok(await f.act({ kind: "create" }))).data.leafId;
  const entryId = f.manager.appendMessage({ role: "user", content: "prefill", timestamp: 3 });
  const { newSessionId, newBranchId } = (await ok(await f.post({ type: "fork", entryId }))).data;
  assert.equal(newBranchId, branchId);
  const copy = await ok(await GET(new Request(`http://localhost/api/sessions/${newSessionId}`),
    { params: Promise.resolve({ id: newSessionId }) }));
  assert.equal(copy.branchBook.current, newBranchId);
});

test("a tree hook label does not add an empty route and all marked entries remain searchable", async (t) => {
  const f = await setup(t);
  const firstUser = f.manager.getBranch().find(e => e.message?.role === "user");
  f.manager.appendLabelChange(firstUser.id, "Question label");
  f.setBeforeTree(() => ({ label: "Answer label" }));
  const created = (await ok(await f.act({ kind: "create", entryId: f.forkId }))).data.leafId;
  const { branchBook, labels } = await ok(await f.get());
  assert.deepEqual(branchBook.routes.map(r => r.id), ["root", created]);
  assert.equal(branchBook.routes[0].turns.length, 2);
  assert.equal(branchBook.routes[1].forkId, f.forkId);
  assert.equal(branchBook.current, created);
  const { rows } = layoutBranches({ ...branchBook, labels }, {
    query: "Question label", showMarks: false, showHidden: false, folded: new Set(), label: row => row.route.name,
  });
  assert.deepEqual(rows[0]?.entryLabels, ["Question label", "Answer label"]);
});

test("branch_action navigates via the SDK and GET recovers switched branches from disk", async (t) => {
  const f = await setup(t);
  const created = (await ok(await f.act({ kind: "create", entryId: f.forkId }, f.mainTip))).data.leafId;
  assert.equal(f.manager.getEntry(created).parentId, f.forkId);
  assert.equal(f.manager.getEntry(created).customType, BRANCH_ENTRY);
  assert.equal((await ok(await f.get())).branchBook.current, created);
  assert.deepEqual(f.session.agent.state.messages.filter((m) => m.role === "user").map((m) => m.content), ["first question"]);

  await ok(await f.act({ kind: "rename", id: created, name: "Alternative" }));
  const switched = (await ok(await f.act({ kind: "switch", id: "root" }))).data.leafId;
  assert.deepEqual(f.beforeTree, [f.forkId, f.mainTip]);
  const reopened = SessionManager.open(f.file);
  assert.equal(reopened.getLeafId(), switched);
  assert.equal(reopened.getEntry(switched).parentId, f.mainTip);
  f.unmount();
  const loaded = await ok(await f.get());
  assert.equal(loaded.leafId, switched);
  assert.equal(loaded.branchBook.current, "root");
  assert.equal(loaded.branchBook.previous, created);
  assert.equal(loaded.branchBook.routes.find((route) => route.id === created).name, "Alternative");
});

test("stale, invalid, busy, concurrent and SDK-cancelled actions cannot append", { timeout: 5000 }, async (t) => {
  const f = await setup(t);
  const initial = f.manager.getEntries().length;
  assert.equal((await f.act({ kind: "create" }, "stale")).status, 409);
  assert.equal((await f.act({ kind: "create" }, 4)).status, 400);
  assert.equal((await f.act({ kind: "switch", id: "missing" })).status, 400);
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  f.setBeforeTree(async ({ signal }) => {
    signal.addEventListener("abort", finish, { once: true });
    entered();
    await gate;
    return { cancel: true };
  });
  const pending = f.act({ kind: "create", entryId: f.forkId });
  await ready;
  try {
    assert.equal(f.wrapper.isRunning(), true);
    assert.equal((await f.act({ kind: "create" })).status, 409);
    assert.equal((await f.post({ type: "prompt", message: "do not send" })).status, 409);
    assert.equal((await ok(await f.get())).leafId, f.mainTip);
    await ok(await f.post({ type: "abort" }));
  } finally {
    finish();
  }
  assert.equal((await pending).status, 409);
  assert.equal(f.manager.getLeafId(), f.mainTip);
  assert.equal(SessionManager.open(f.file).getEntries().length, initial);
  assert.equal(f.wrapper.isRunning(), false);
  await ok(await f.act({ kind: "create" }));
});

test("a tree hook can get an extension UI response while the branch action is locked", { timeout: 5000 }, async (t) => {
  const f = await setup(t);
  f.setBeforeTree(async (_event, ctx) => ({ cancel: !await ctx.ui.confirm("Change branch?", "Choose to continue") }));
  let show;
  const dialog = new Promise((resolve) => { show = resolve; });
  f.wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "confirm") show(event);
  });
  const action = f.act({ kind: "create", entryId: f.forkId });
  const { id } = await dialog;
  assert.equal(f.wrapper.isAwaitingInput(), true);
  await ok(await f.post({ type: "extension_ui_response", id, confirmed: true }));
  await ok(await action);
});

test("a prompt addressed to a branch in another tab is rejected as unsent", async (t) => {
  const f = await setup(t);
  const { leafId: branchId } = (await ok(await f.act({ kind: "create" }))).data;
  const before = f.manager.getEntries().length;
  const rejected = await f.post({ type: "prompt", message: "wrong branch", expectedBranchId: "root" });
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), {
    accepted: false, code: "prompt_rejected", error: "The session branch has changed; the message was not sent",
  });
  assert.equal(f.manager.getEntries().length, before);
  f.faux.setResponses([fauxAssistantMessage([fauxText("reply")]), fauxAssistantMessage([fauxText("legacy reply")])]);
  await ok(await f.post({ type: "prompt", message: "correct branch", expectedBranchId: branchId }));
  await f.session.waitForIdle();
  await ok(await f.post({ type: "prompt", message: "legacy sender without branch id" }));
  await f.session.waitForIdle();
  const userTexts = f.manager.getBranch()
    .filter((e) => e.type === "message" && e.message.role === "user")
    .map(({ message: { content } }) => typeof content === "string" ? content : content.map((block) => block.text).join(""));
  assert.deepEqual(userTexts, ["first question", "main follow-up", "correct branch", "legacy sender without branch id"]);
});
