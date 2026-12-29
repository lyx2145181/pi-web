import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-new-session-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await sleep(10);
}

const header = (file) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]);

/**
 * A persisted session whose extension commands can open a new session, the way the registry
 * starts one: the replacement is an AgentSessionWrapper of its own on the file pi-web wrote.
 */
async function startSession(t, extension) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-new-session-cwd-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-web-new-session-dir-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-new-session" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const started = [];
  const unregistered = [];

  async function open(sessionManager, startOptions, waitReady = true, collectEvents = true) {
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      extensionFactories: [extension],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: faux.getModel("faux-new-session"),
      ...(startOptions?.thinkingLevel ? { thinkingLevel: startOptions.thinkingLevel } : {}),
      sessionManager,
      settingsManager,
      resourceLoader,
    });
    const events = [];
    const wrapper = new AgentSessionWrapper(session, {
      startNewSession: async (newSessionId, newSessionFile, newOptions) => {
        // As startRpcSession(): the wrapper starts binding, but the start does not wait for it.
        const next = await open(SessionManager.open(newSessionFile, dirname(newSessionFile)), newOptions, false, false);
        started.push({ newSessionId, newSessionFile, options: newOptions, wrapper: next.wrapper });
        return next.wrapper;
      },
    });
    t.after(() => wrapper.destroy());
    wrapper.onDestroy(() => unregistered.push(wrapper.sessionId));
    wrapper.start();
    if (collectEvents) wrapper.onEvent((event) => events.push(event));
    wrapper.beginExtensionBinding();
    if (waitReady) await wrapper.waitUntilReady();
    return { session, wrapper, events };
  }

  const source = await open(SessionManager.create(cwd, sessionDir));
  return { faux, cwd, sessionDir, started, unregistered, ...source };
}

test("an extension command's ctx.newSession() opens a session of its own and the page follows it (#2155)", async (t) => {
  const seen = { beforeSwitch: [], withSession: [], setupFile: null };
  const { faux, wrapper, session, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.on("session_before_switch", (event) => { seen.beforeSwitch.push(event.reason); });
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        const parentSession = ctx.sessionManager.getSessionFile();
        const result = await ctx.newSession({
          parentSession,
          setup: async (sessionManager) => {
            seen.setupFile = sessionManager.getSessionFile();
            sessionManager.appendCustomEntry("handoff-test", { from: parentSession });
          },
          withSession: async (replacementCtx) => {
            seen.withSession.push(replacementCtx.sessionManager.getSessionId());
            void replacementCtx.sendUserMessage("kickoff brief");
          },
        });
        seen.result = result;
      },
    });
  });

  // The source has a conversation, so it is on disk as the handoff's parent.
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const sourceFile = session.sessionFile;
  assert.ok(sourceFile && existsSync(sourceFile));

  faux.setResponses([fauxAssistantMessage([fauxText("kickoff answered")])]);
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);

  assert.deepEqual(seen.result, { cancelled: false });
  assert.deepEqual(seen.beforeSwitch, ["new"]);
  assert.equal(started.length, 1);
  const [{ newSessionId, newSessionFile, wrapper: next }] = started;
  assert.notEqual(newSessionId, wrapper.sessionId);
  assert.equal(dirname(newSessionFile), dirname(sourceFile));
  assert.equal(dirname(newSessionFile), sessionDir);
  assert.equal(header(newSessionFile).parentSession, sourceFile);
  assert.equal(seen.setupFile, newSessionFile);
  assert.deepEqual(seen.withSession, [newSessionId]);
  assert.equal(next.sessionId, newSessionId);
  // The model the source ran on.
  assert.equal(started[0].options.initialModel?.modelId, "faux-new-session");

  const replaced = events.find((e) => e.type === "session_replaced");
  assert.deepEqual(replaced, { type: "session_replaced", sessionId: wrapper.sessionId, newSessionId });
  // A stream that opens later is told too.
  const late = [];
  if (wrapper.isAlive()) {
    wrapper.onEvent((event) => late.push(event))();
    assert.ok(late.some((e) => e.type === "session_replaced" && e.newSessionId === newSessionId));
  }

  // The kickoff ran in the new session, whose setup entry it kept; the source closed after the command.
  await waitFor(() => !wrapper.isAlive());
  assert.equal(wrapper.isAlive(), false);
  await waitFor(() => next.inner.sessionManager.getEntries().some((e) => e.type === "message" && e.message.role === "assistant"));
  const entries = next.inner.sessionManager.getEntries();
  assert.ok(entries.some((e) => e.type === "custom" && e.customType === "handoff-test"));
  assert.ok(entries.some((e) => e.type === "message" && e.message.role === "user"
    && JSON.stringify(e.message.content).includes("kickoff brief")));
  assert.ok(next.isAlive());
  // The source session's file is kept, untouched by the new one.
  assert.ok(existsSync(sourceFile));
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, 2);
});

test("ctx.newSession() from a follow-up command queued at agent_settled, as pi-agent-handoff sends it", async (t) => {
  const state = { pending: true, result: undefined };
  const { faux, wrapper, events, started } = await startSession(t, (pi) => {
    pi.on("agent_settled", () => {
      if (!state.pending) return;
      state.pending = false;
      pi.sendUserMessage("/handoff-new", { deliverAs: "followUp", expandPromptTemplates: true });
    });
    pi.registerCommand("handoff-new", {
      handler: async (_args, ctx) => {
        state.result = await ctx.newSession({ parentSession: ctx.sessionManager.getSessionFile() });
      },
    });
  });
  // Only the source's first run settles while the handoff is pending.
  faux.setResponses([fauxAssistantMessage([fauxText("reply")])]);
  await wrapper.send({ type: "prompt", message: "work" });
  await waitFor(() => state.result !== undefined);
  assert.deepEqual(state.result, { cancelled: false });
  assert.equal(started.length, 1);
  assert.ok(events.some((e) => e.type === "session_replaced" && e.newSessionId === started[0].newSessionId));
  await waitFor(() => !wrapper.isAlive());
  assert.equal(wrapper.isAlive(), false);
});

test("session_before_switch may cancel ctx.newSession(), which then opens nothing", async (t) => {
  const seen = {};
  const { faux, wrapper, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.on("session_before_switch", () => ({ cancel: true }));
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: true });
  assert.equal(started.length, 0);
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  await sleep(100);
  assert.ok(wrapper.isAlive());
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, 1);
});

test("without a way to start sessions (a subagent, a side chat) ctx.newSession() stays cancelled", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-new-session-none-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-none" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const seen = {};
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => pi.registerCommand("nuova", { handler: async (_a, ctx) => { seen.result = await ctx.newSession(); } })],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel("faux-none"),
    sessionManager: SessionManager.inMemory(cwd), settingsManager, resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session, {});
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: true });
  await nextTurn();
  assert.ok(wrapper.isAlive());
});

test("ctx.newSession() without options still lands beside the source with parentSession set, on its thinking level", async (t) => {
  const seen = {};
  const { faux, wrapper, session, events, started } = await startSession(t, (pi) => {
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  session.setThinkingLevel("high");
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const sourceFile = session.sessionFile;
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: false });
  assert.equal(started.length, 1);
  assert.equal(header(started[0].newSessionFile).parentSession, sourceFile);
  assert.equal(dirname(started[0].newSessionFile), dirname(sourceFile));
  assert.equal(started[0].options.thinkingLevel, session.thinkingLevel);
});

test("ctx.newSession() while the source still streams answers { cancelled: true } and writes nothing", async (t) => {
  const seen = {};
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { faux, wrapper, session, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length;
  faux.setResponses([async () => { await gate; return fauxAssistantMessage([fauxText("late")]); }]);
  void wrapper.send({ type: "prompt", message: "long run" });
  await waitFor(() => session.isStreaming);
  assert.ok(session.isStreaming);
  // pi runs an extension command at once, even while the agent streams.
  await wrapper.send({ type: "prompt", message: "/nuova", streamingBehavior: "steer" });
  await waitFor(() => seen.result !== undefined);
  release();
  assert.deepEqual(seen.result, { cancelled: true });
  assert.equal(started.length, 0);
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, files);
  await waitFor(() => !wrapper.isRunning());
  assert.ok(wrapper.isAlive());
});

test("a blocking session_start dialog in the new session reaches the page through session_replaced, and withSession waits for it", async (t) => {
  const seen = {
    blockStart: false,
    startEntered: false,
    startFinished: false,
    answer: undefined,
    order: [],
    result: undefined,
    withSession: [],
    error: undefined,
  };
  const { faux, wrapper, events, started } = await startSession(t, (pi) => {
    pi.on("session_start", async (_event, ctx) => {
      if (!seen.blockStart) return;
      seen.startEntered = true;
      seen.order.push("session_start asked");
      seen.answer = await ctx.ui.confirm("Continue new session?", "Asked at session_start");
      seen.startFinished = true;
      seen.order.push("session_start done");
    });
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        try {
          seen.result = await ctx.newSession({
            setup: async (sessionManager) => {
              seen.order.push("setup");
              sessionManager.appendCustomEntry("handoff-test", { from: ctx.sessionManager.getSessionFile() });
            },
            withSession: async (replacementCtx) => {
              seen.order.push("withSession");
              seen.withSession.push(replacementCtx.sessionManager.getSessionId());
              void replacementCtx.sendUserMessage("kickoff brief");
            },
          });
        } catch (error) {
          seen.error = error;
        }
      },
    });
  });

  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());

  seen.blockStart = true;
  const sending = wrapper.send({ type: "prompt", message: "/nuova" });
  sending.catch(() => {});
  await waitFor(() => seen.startEntered && started.length === 1, 2000);
  await waitFor(() => events.some((e) => e.type === "session_replaced"), 1000);
  const replaced = events.find((e) => e.type === "session_replaced");
  assert.ok(replaced, "the old page is told about the new session while its session_start waits on a dialog");
  const next = started[0].wrapper;
  assert.equal(replaced.newSessionId, next.sessionId);
  // Setup finished before the switch; withSession and its prompt wait for the binding.
  assert.deepEqual(seen.order, ["session_start asked", "setup"]);
  assert.equal(seen.startFinished, false);
  assert.equal(seen.withSession.length, 0);

  // The page opens the new session's stream after session_replaced: the pending dialog is replayed.
  const nextEvents = [];
  next.onEvent((event) => nextEvents.push(event));
  const dialog = nextEvents.find((e) => e.type === "extension_ui_request" && e.method === "confirm");
  assert.ok(dialog, "the new session's stream replays its pending session_start dialog");
  assert.equal(dialog.title, "Continue new session?");
  assert.equal(seen.withSession.length, 0);
  assert.equal(
    next.inner.sessionManager.getEntries().some((e) => e.type === "message" && JSON.stringify(e.message.content).includes("kickoff brief")),
    false,
  );

  faux.setResponses([fauxAssistantMessage([fauxText("kickoff answered")])]);
  await next.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
  await sending;
  assert.equal(seen.error, undefined);
  assert.deepEqual(seen.result, { cancelled: false });
  assert.equal(seen.answer, true);
  assert.ok(seen.order.indexOf("session_start done") < seen.order.indexOf("withSession"), "withSession ran only after session_start finished");
  assert.deepEqual(seen.withSession, [next.sessionId]);
  await waitFor(() => next.inner.sessionManager.getEntries().some((e) => e.type === "message" && e.message.role === "assistant"));
  const entries = next.inner.sessionManager.getEntries();
  assert.ok(entries.some((e) => e.type === "custom" && e.customType === "handoff-test"));
  assert.ok(entries.some((e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes("kickoff brief")));
  await waitFor(() => !wrapper.isAlive());
  assert.ok(next.isAlive());
});

test("a failing setup does not send session_replaced even while the new session_start waits on a dialog", async (t) => {
  const seen = {
    blockStart: false,
    setupCalled: false,
    result: undefined,
    error: undefined,
    dialogAnswer: undefined,
    startFinished: false,
  };
  const { faux, wrapper, events, started, unregistered } = await startSession(t, (pi) => {
    pi.on("session_start", async (_event, ctx) => {
      if (!seen.blockStart) return;
      seen.dialogAnswer = await ctx.ui.confirm("Continue new session?", "Asked at session_start");
      seen.startFinished = true;
    });
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        try {
          seen.result = await ctx.newSession({
            setup: async () => {
              seen.setupCalled = true;
              throw new Error("setup failed");
            },
          });
        } catch (error) {
          seen.error = error instanceof Error ? error.message : String(error);
        }
      },
    });
  });

  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());

  seen.blockStart = true;
  const sending = wrapper.send({ type: "prompt", message: "/nuova" });
  sending.catch(() => {});
  await waitFor(() => seen.setupCalled && seen.error !== undefined, 2000);
  assert.equal(seen.error, "setup failed");
  assert.equal(seen.result, undefined);
  assert.equal(started.length, 1);
  const next = started[0].wrapper;
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  assert.ok(wrapper.isAlive());
  await sending;
  assert.equal(events.some((e) => e.type === "session_replaced"), false);

  // The unpublished replacement is closed through shutdown: its dialog is cancelled, its
  // binding ends, it unregisters, and its session file stays on disk.
  await waitFor(() => seen.startFinished && seen.dialogAnswer === false);
  assert.equal(seen.startFinished, true);
  assert.equal(seen.dialogAnswer, false);
  assert.equal(next.isAlive(), false);
  assert.equal(next.ui.pendingUiRequests.size, 0);
  assert.ok(unregistered.includes(next.sessionId));
  assert.ok(existsSync(started[0].newSessionFile));

  // The source is still usable and no longer locked in a replacement.
  faux.setResponses([fauxAssistantMessage([fauxText("still here")])]);
  await wrapper.send({ type: "prompt", message: "again" });
  await waitFor(() => events.filter((e) => e.type === "agent_settled").length >= 2 && !wrapper.isRunning());
  assert.ok(wrapper.isAlive());
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
});

test("a failing setup leaves a replacement another page is using open, with its dialog reachable", async (t) => {
  let releaseSetup;
  const gate = new Promise((resolve) => { releaseSetup = resolve; });
  const seen = { blockStart: false, setupEntered: false, result: undefined, error: undefined, dialogAnswer: undefined };
  const { faux, wrapper, events, started, unregistered } = await startSession(t, (pi) => {
    pi.on("session_start", async (_event, ctx) => {
      if (!seen.blockStart) return;
      seen.dialogAnswer = await ctx.ui.confirm("Continue new session?", "Asked at session_start");
    });
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        try {
          seen.result = await ctx.newSession({
            setup: async () => {
              seen.setupEntered = true;
              await gate;
              throw new Error("setup failed");
            },
          });
        } catch (error) {
          seen.error = error instanceof Error ? error.message : String(error);
        }
      },
    });
  });

  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());

  seen.blockStart = true;
  const sending = wrapper.send({ type: "prompt", message: "/nuova" });
  sending.catch(() => {});
  await waitFor(() => seen.setupEntered && started.length === 1, 2000);
  const next = started[0].wrapper;
  const otherPageEvents = [];
  const stopOtherPage = next.onEvent((event) => otherPageEvents.push(event));
  const dialog = otherPageEvents.find((e) => e.type === "extension_ui_request" && e.method === "confirm");
  assert.ok(dialog, "the other page sees the session_start dialog");

  releaseSetup();
  await sending;
  assert.equal(seen.error, "setup failed");
  assert.equal(seen.result, undefined);
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  assert.equal(next.isAlive(), true);
  assert.equal(unregistered.includes(next.sessionId), false);
  assert.equal(seen.dialogAnswer, undefined);

  // That page can still answer the dialog and finish the session_start binding.
  await next.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
  await next.waitUntilReady();
  assert.equal(seen.dialogAnswer, true);
  assert.ok(next.isAlive());
  assert.ok(existsSync(started[0].newSessionFile));
  stopOtherPage();
});

test("a branch action is refused while ctx.newSession() is replacing the session", { timeout: 5000 }, async (t) => {
  let entered;
  const setupEntered = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = {};
  const { faux, wrapper, session, events, started } = await startSession(t, (pi) => {
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        seen.result = await ctx.newSession({
          setup: async () => { entered(); await gate; },
        });
      },
    });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const leafId = session.sessionManager.getLeafId();
  const replacing = wrapper.send({ type: "prompt", message: "/nuova" });
  await setupEntered;
  try {
    await assert.rejects(
      wrapper.send({ type: "branch_action", action: { kind: "create" }, expectedLeafId: leafId }),
      (error) => error?.status === 409 && /being copied|busy/.test(error.message),
    );
  } finally {
    release();
  }
  await replacing;
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: false });
  assert.equal(started.length, 1);
});
