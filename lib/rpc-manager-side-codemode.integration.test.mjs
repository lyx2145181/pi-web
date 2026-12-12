import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

// A Code mode parent's request is not a side chat's capability policy.

/** A scratch agent dir whose settings turn Code mode on, and a project. */
async function scratch(t, codemode) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-side-codemode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  await mkdir(join(dir, "agent"), { recursive: true });
  await writeFile(join(dir, "agent", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], ...(codemode ? { codemode } : {}) }));
  const cwd = join(dir, "project");
  await mkdir(cwd, { recursive: true });
  return cwd;
}

const faux = fauxProvider({ models: [{ id: "faux-side-codemode" }] });

async function answerWithFaux(session) {
  session.inner.modelRuntime.registerNativeProvider(faux.provider);
  await session.inner.setModel(faux.getModel("faux-side-codemode"));
}

async function promptAndSettle(session, message) {
  let off;
  const done = new Promise((resolve) => {
    off = session.onEvent((event) => { if (event.type === "prompt_done") resolve(); });
  });
  try {
    await session.send({ type: "prompt", message });
    await done;
  } finally {
    off();
  }
}

/** A parent that answered one turn, and the request that turn sent. */
async function parentWithOneTurn(t, cwd) {
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { session } = await startRpcSession(`side-codemode-${randomUUID()}`, "", cwd, {});
  t.after(() => session.shutdown());
  await answerWithFaux(session);
  let request;
  faux.setResponses([(context) => {
    request = structuredClone(context);
    return fauxAssistantMessage([fauxText("parent answer")]);
  }]);
  await promptAndSettle(session, "parent question");
  assert.ok(request, "the parent sent a request");
  return { file: session.inner.sessionManager.getSessionFile(), request };
}

async function startSide(t, parentFile) {
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const side = createSideSession(parentFile);
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());
  await answerWithFaux(session);
  return { side, session };
}

const declared = (request) => getCurrentTools(request.messages.filter((message) => message.role === "system"))
  .map((tool) => tool.name).sort();

for (const [label, codemode, parentTools, sideTools] of [
  // "only" hides direct tools in the provider request, not in the stored branch.
  ["only", { mode: "only" }, ["codemode"], ["bash", "read"]],
  ["on", undefined, ["bash", "codemode", "edit", "read", "write"], ["bash", "read"]],
]) {
  test(`a side chat of a Code mode parent (${label}) keeps the hard list before and during requests`, { timeout: 15_000 }, async (t) => {
    const cwd = await scratch(t, codemode);
    const parent = await parentWithOneTurn(t, cwd);
    assert.deepEqual(declared(parent.request), parentTools);

    const { side, session } = await startSide(t, parent.file);
    const check = (wrapper) => {
      assert.deepEqual(wrapper.inner.getAllTools().map((tool) => tool.name).sort(), sideTools);
      assert.deepEqual(wrapper.inner.getActiveToolNames().sort(), sideTools);
      assert.equal(wrapper.inner.getToolDefinition("codemode"), undefined);
    };
    check(session);

    await writeFile(join(cwd, "note.txt"), "SIDE-FIXTURE-NOTE\n");
    let request;
    faux.setResponses([(context) => {
      request = structuredClone(context);
      return fauxAssistantMessage([
        fauxToolCall("read", { path: "note.txt" }, { id: "allowed-read" }),
        fauxToolCall("codemode", { code: 'return "fixture";' }, { id: "denied-script" }),
      ], { stopReason: "toolUse" });
    }, fauxAssistantMessage([fauxText("side answer")])]);
    await promptAndSettle(session, "side question");
    assert.ok(request, "the side chat sent a request");
    assert.deepEqual(declared(request), sideTools);
    const results = session.inner.agent.state.messages.filter((message) => message.role === "toolResult");
    const read = results.find((message) => message.toolCallId === "allowed-read");
    const script = results.find((message) => message.toolCallId === "denied-script");
    assert.equal(read?.isError, false);
    assert.match(read.content.map((block) => block.text).join("\n"), /SIDE-FIXTURE-NOTE/);
    assert.equal(script?.isError, true);
    check(session);
    await session.send({ type: "reload" });
    check(session);

    await session.shutdown();
    const { startRpcSession } = await jiti.import("./rpc-manager.ts");
    const { session: reopened } = await startRpcSession(side.sessionId, side.path);
    t.after(() => reopened.shutdown());
    check(reopened);
  });
}
