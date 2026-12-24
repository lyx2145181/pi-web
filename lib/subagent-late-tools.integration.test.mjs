import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// Registers its tool at session_start, as pi's examples/extensions/dynamic-tools.ts does, and
// tries to switch on `write`, which the profiles leave out.
const LATE_EXTENSION = `export default function (pi) {
  pi.on("session_start", () => {
    pi.registerTool({ name: "late_tool", label: "late", description: "late", parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "LATE_OK" }] }) });
    pi.setActiveTools([...pi.getActiveTools(), "write"]);
  });
}
`;

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "subagent-late-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Keep extensions under a sibling agentDir, as a real install does: a project cwd that is also
  // the agent dir makes the pre-import catalog treat the extensions as project resources.
  const cwd = join(dir, "cwd");
  const agentDir = join(dir, "agent");
  await mkdir(cwd);
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir; });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions", "late.ts"), LATE_EXTENSION);
  await writeFile(join(agentDir, "extensions", "other.ts"), "export default function () {}\n");
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  const latePath = join(agentDir, "extensions", "late.ts").replaceAll("\\", "/");
  const otherPath = join(agentDir, "extensions", "other.ts").replaceAll("\\", "/");
  await writeFile(join(cwd, ".pi", "agents", "all.md"), `---\ndescription: All\ntools: read\nextensions: ["${latePath}", "${otherPath}"]\n---\nCHILD\n`);
  await writeFile(join(cwd, ".pi", "agents", "scoped.md"), `---\ndescription: Scoped\ntools: read\nextensions: ["${latePath}"]\n---\nCHILD\n`);
  await writeFile(join(cwd, ".pi", "agents", "selected.md"), "---\ndescription: Selected\ntools: read, ext:other\n---\nCHILD\n");

  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true } });
  const { session: parentSession } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), model: faux.getModel("faux-model") });
  t.after(() => parentSession.dispose());

  const jiti = createJiti(import.meta.url);
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { readSubagentSessionResources, listSubagentProfileSources, saveSubagentProfile } = await jiti.import("./subagents.ts");
  const { withExtensionToolHints, readSubagentResourceCatalog } = await jiti.import("./subagent-resource-catalog.ts");
  const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");
  const parentId = parentSession.sessionId;
  const wrappers = new Map();
  const parent = { inner: parentSession, cwd, sessionFile: join(cwd, "parent.jsonl"), isAlive: () => true, isRunning: () => false };
  const state = { child: undefined };
  const controller = createSubagentController({
    getSession: (id) => id === parentId ? parent : wrappers.get(id),
    registerSession(inner, options) {
      state.child = new AgentSessionWrapper(inner, options);
      state.child.start(); state.child.beginExtensionBinding(); wrappers.set(inner.sessionId, state.child);
    },
    reopenSession: async () => { throw new Error("unused"); }, resolveSessionPath: async () => state.child.sessionFile,
    invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true,
  });
  t.after(async () => { if (state.child?.isAlive()) await state.child.shutdown(); });

  // The model calls `late_tool`; returns what it was declared and what the call answered.
  let calls = 0;
  const callLateTool = async (run) => {
    const id = `call-${++calls}`;
    let declared;
    faux.setResponses([
      (context) => {
        declared = getCurrentTools(context.messages).map((tool) => tool.name);
        return fauxAssistantMessage(fauxToolCall("late_tool", {}, { id }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage([fauxText("done")]),
    ]);
    await run();
    const result = state.child.inner.sessionManager.getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id).message;
    return { declared, text: result.content.map((block) => block.text).join("") };
  };
  const spawn = (profile) => callLateTool(async () => {
    const execution = await controller.extensionRuntime.start({ parentContext: parentSession, parentToolCallId: "start", profile, task: "work", description: "work" });
    assert.equal((await execution.completion).status, "completed");
  });
  const catalog = withExtensionToolHints(await readSubagentResourceCatalog(cwd, agentDir));
  const lateOwner = catalog.extensions.find((entry) => entry.path === latePath).toolGrantOwner;
  const get = (name) => listSubagentProfileSources(cwd).find((entry) => entry.name === name);
  const save = (name, tools) => saveSubagentProfile(cwd, "global", { ...get("selected"), name, extensions: [latePath] }, undefined,
    [{ owner: lateOwner, tools }]);
  return { faux, state, callLateTool, spawn, readSubagentSessionResources, startRpcSession, save, get,
    setInstalledVersion: (upgraded) => writeFile(latePath, LATE_EXTENSION.replace('    pi.setActiveTools',
      '    pi.registerTool({ name: "old_tool", label: "old", description: "old", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });\n    pi.setActiveTools')
      .replace('name: "late_tool"', upgraded ? 'name: "late_tool"' : 'name: "placeholder"')) };
}

test("a child loading extensions without selectors can call a tool registered at session_start (#883)", async (t) => {
  const { faux, state, callLateTool, spawn, readSubagentSessionResources, startRpcSession } = await setup(t);
  const assertLateTool = ({ declared, text }) => {
    assert.ok(declared.includes("late_tool"));
    assert.equal(text, "LATE_OK");
    // The profile's built-ins are the only ones registered, so an extension cannot switch `write`
    // on. Read by source, so a built-in a later SDK adds outside `SDK_BUILTIN_TOOLS` shows up here.
    const builtins = state.child.inner.getAllTools().filter((tool) => tool.sourceInfo.source === "builtin");
    assert.deepEqual(builtins.map((tool) => tool.name), ["read"]);
    assert.ok(!state.child.inner.getActiveToolNames().includes("write"));
  };

  assertLateTool(await spawn("all"));
  // Our v3 snapshot freezes a toolPolicy instead of the upstream allExtensionTools flag: a
  // profile with extensions and no selectors keeps every approved extension tool (`implicitAll`).
  const snapshot = readSubagentSessionResources(state.child.inner.sessionManager.getEntries());
  assert.equal(snapshot.allExtensionTools, undefined);
  assert.equal(snapshot.toolPolicy.mode, "implicitAll");

  await state.child.send({ type: "reload" });
  assertLateTool(await callLateTool(() => state.child.inner.prompt("again")));

  // Reopening builds the same tool options from the snapshot. Only provider construction is replaced.
  const id = state.child.inner.sessionId, file = state.child.sessionFile;
  await state.child.shutdown();
  const originalCreate = ModelRuntime.create;
  ModelRuntime.create = async (...args) => {
    const runtime = await originalCreate.apply(ModelRuntime, args);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  t.after(() => { ModelRuntime.create = originalCreate; });
  state.child = (await startRpcSession(id, file)).session;
  await state.child.waitUntilReady();
  assertLateTool(await callLateTool(() => state.child.inner.prompt("reopened")));
});

test("an extensions: list without selectors admits its extensions' late tools too", async (t) => {
  const { spawn } = await setup(t);
  const { declared, text } = await spawn("scoped");
  assert.ok(declared.includes("late_tool"));
  assert.equal(text, "LATE_OK");
});

test("`ext:` selectors still admit only the tools they name", async (t) => {
  const { state, spawn, readSubagentSessionResources } = await setup(t);
  const { declared, text } = await spawn("selected");
  assert.ok(!declared.includes("late_tool"));
  assert.match(text, /not found/);
  assert.equal(readSubagentSessionResources(state.child.inner.sessionManager.getEntries()).allExtensionTools, undefined);
});

test("saved explicit All admits a newly installed late tool, Custom does not and reload keeps frozen grants", async (t) => {
  const { state, spawn, save, get, setInstalledVersion, callLateTool, readSubagentSessionResources } = await setup(t);
  await setInstalledVersion(false);
  save("grant-all", "all");
  save("grant-custom", ["old_tool"]);
  assert.equal(get("grant-all").extensionToolGrants[0].tools, "all");
  assert.deepEqual(get("grant-custom").extensionToolGrants[0].tools, ["old_tool"]);

  const before = await spawn("grant-all");
  assert.ok(before.declared.includes("old_tool"));
  assert.ok(!before.declared.includes("late_tool"));
  await setInstalledVersion(true);
  // SDK caches imported factories; its normal explicit reload reads the installed code.
  await state.child.send({ type: "reload" });
  assert.equal((await callLateTool(() => state.child.inner.prompt("upgraded"))).text, "LATE_OK");
  await state.child.shutdown();
  const after = await spawn("grant-all");
  assert.ok(after.declared.includes("old_tool"));
  assert.ok(after.declared.includes("late_tool"));
  assert.equal(after.text, "LATE_OK");
  assert.equal(readSubagentSessionResources(state.child.inner.sessionManager.getEntries()).toolPolicy.grants[0].tools, "all");

  save("grant-all", []);
  await state.child.send({ type: "reload" });
  assert.equal((await callLateTool(() => state.child.inner.prompt("frozen"))).text, "LATE_OK");
  await state.child.shutdown();

  const custom = await spawn("grant-custom");
  assert.ok(custom.declared.includes("old_tool"));
  assert.ok(!custom.declared.includes("late_tool"));
  assert.match(custom.text, /policy denied|not found/);
  await state.child.shutdown();
  const empty = await spawn("grant-all");
  assert.ok(!empty.declared.includes("old_tool"));
  assert.ok(!empty.declared.includes("late_tool"));
});
