import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// Opening a session while a long tool runs: the stream replays the running tool,
// then the mount's state read arrives. It reports only isStreaming, which cannot
// say what the run is waiting on, so it must not replace the running tool with
// "waiting for model" — the tool can run for minutes and sends no further events.
// `connected` is another matter: the server replays every call still running
// right after it, so it starts from none and the replay is the whole list.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();

// useSessionEventStream's EVENT_STREAM_RECONNECT_DELAY_MS.
const RECONNECT_DELAY_MS = 1_000;

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };

const sessionData = {
  sessionId: "s1",
  filePath: "",
  totalActiveMs: 0,
  tree: [],
  leafId: null,
  context: {
    messages: [], entryIds: [], oldestEntryId: null, hasMore: false, turnsBefore: 0,
    thinkingLevel: "off", model: null,
  },
};

// What a reconnecting client receives for a call that is still running.
const runningCodemode = {
  type: "tool_execution_update",
  toolCallId: "call_1",
  toolName: "codemode",
  partialResult: {
    content: [],
    details: { calls: [{ id: "call_1/1", name: "bash", args: "{\"command\":\"sleep 600\"}", status: "running" }] },
  },
};

async function setup(options = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sources = [];
  const stateRead = Promise.withResolvers();
  const server = {
    entries: [],
    live: { running: true, state: { isStreaming: true } },
    hold: {},
    reads: [],
  };
  const holdNext = (kind) => {
    const gate = Promise.withResolvers();
    server.hold[kind] = gate;
    return gate.resolve;
  };
  const read = async (kind, body) => {
    server.reads.push(kind);
    const response = json(body);
    const gate = server.hold[kind];
    delete server.hold[kind];
    if (gate) await gate.promise;
    return response;
  };
  let mountStateRead = true;
  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) {
      this.readyState = 1;
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.startsWith("/api/sessions/s1?")) {
      return read("summary", {
        ...sessionData,
        leafId: server.entries.at(-1)?.[0] ?? null,
        context: {
          ...sessionData.context,
          entryIds: server.entries.map(([id]) => id),
          messages: server.entries.map(([, message]) => message),
        },
      });
    }
    if (url === "/api/sessions/s1/state") {
      if (mountStateRead) {
        mountStateRead = false;
        return stateRead.promise;
      }
      return read("state", server.live);
    }
    if (url.startsWith("/api/agent/s1/lease?holder=")) return json({ success: true, running: true, awaitingInput: false, subagentsActive: false });
    if (url === "/api/agent/s1" && init.body) return json({ success: true, data: [] });
    if (url.startsWith("/api/agent/s1")) return read(url.includes("?") ? "status" : "full-state", server.live);
    throw new Error(`unexpected fetch ${url} ${init.body ?? ""}`);
  };

  const hook = renderHook(useAgentSession, { session: { id: "s1", name: "S", cwd: "/project" }, ...options });
  await settle();
  hook.flush();
  const stream = () => sources.find((source) => source.readyState !== 2);
  const emit = async (...events) => {
    for (const event of events) stream().emit(event);
    await settle();
    hook.flush();
  };
  // The mount's own state read, reporting only that the run streams.
  const landStateRead = async () => {
    stateRead.resolve(json({ running: true, state: { isStreaming: true, isPromptRunning: false } }));
    await settle();
    hook.flush();
  };
  // The stream breaks and the connection opens a new one after its delay.
  const reconnect = async () => {
    const broken = stream();
    broken.onerror?.();
    mock.timers.tick(RECONNECT_DELAY_MS);
    await settle();
    hook.flush();
    assert.notEqual(stream(), broken, "a new stream opened");
  };
  const phase = () => hook.result.agentPhase;
  const toolNames = () => phase()?.tools?.map((tool) => tool.name);
  return { hook, emit, landStateRead, reconnect, phase, toolNames, sources, server, holdNext };
}

function teardown(state) {
  state.hook.unmount();
  mock.timers.reset();
}

test("an extension's session end hands the session back and never reconnects", async () => {
  const ended = [];
  const state = await setup({ onSessionEnded: (id) => ended.push(id) });
  try {
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    await state.emit({ type: "session_ended", sessionId: "s1" });
    assert.deepEqual(ended, ["s1"]);
    assert.equal(state.sources[0].readyState, 2);
    mock.timers.tick(90_000);
    await settle();
    state.hook.flush();
    assert.equal(state.sources.length, 1, "no reconnect after end");
  } finally {
    teardown(state);
  }
});

test("a replayed running tool keeps its phase when the mount's state read lands", async () => {
  const state = await setup();
  try {
    // 1. The stream connects mid-run and replays the call that is running.
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true }, runningCodemode);
    assert.equal(state.phase()?.kind, "running_tools");

    // 2. The mount's own state read lands afterwards, reporting only isStreaming.
    await state.landStateRead();

    assert.equal(state.hook.result.agentRunning, true);
    assert.equal(state.phase()?.kind, "running_tools");
    assert.deepEqual(state.toolNames(), ["codemode"]);
  } finally {
    teardown(state);
  }
});

test("a state read that lands before the stream connects is followed by the replay", async () => {
  const state = await setup();
  try {
    await state.landStateRead();
    assert.deepEqual(state.phase(), { kind: "waiting_model" });

    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true }, runningCodemode);
    assert.equal(state.phase()?.kind, "running_tools");
    assert.deepEqual(state.toolNames(), ["codemode"]);
  } finally {
    teardown(state);
  }
});

test("a reconnect lists only the calls the server replays, not one that ended while the stream was down", async () => {
  const state = await setup();
  try {
    await state.emit(
      { type: "connected", sessionId: "s1", isStreaming: true },
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash" },
    );
    await state.landStateRead();
    assert.deepEqual(state.toolNames(), ["bash"]);

    // bash ended and the model called read while the stream was down: its end
    // never reached the page, and the replay holds read alone.
    await state.reconnect();
    await state.emit(
      { type: "connected", sessionId: "s1", isStreaming: true },
      { type: "tool_execution_start", toolCallId: "call_2", toolName: "read" },
    );
    assert.deepEqual(state.toolNames(), ["read"]);

    // Nothing running at the next reconnect: the model is answering.
    await state.reconnect();
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    assert.deepEqual(state.phase(), { kind: "waiting_model" });
  } finally {
    teardown(state);
  }
});

const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });
const toolResult = { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "file contents" }], timestamp: 2 };
const idle = { running: true, state: { isStreaming: false, queuedMessages: { steering: [], followUp: [] } } };

for (const held of ["summary", "state"]) {
  test(`a reconnect's slow ${held} cannot win over the final settlement read`, async () => {
    const ends = [];
    const env = await setup({ onAgentEnd: (event) => ends.push(event) });
    try {
      await env.landStateRead();
      await env.emit({ type: "connected", isStreaming: true });
      await env.reconnect();
      env.server.entries = [["call", assistant("while disconnected")], ["result", toolResult]];
      env.server.live.state.queuedMessages = { steering: ["old queue"], followUp: [] };
      const releaseCatchUp = env.holdNext(held);
      await env.emit({ type: "connected", isStreaming: true });
      if (held === "state") assert.deepEqual(env.hook.result.entryIds, ["call", "result"], "catch up before the run ends");

      // agent_end already reads, but pi can still persist entries before agent_settled.
      const releaseEnd = env.holdNext("summary");
      const releaseOldQueue = env.holdNext("full-state");
      await env.emit({ type: "agent_end" });
      env.server.entries.push(["final", assistant("the final reply")]);
      env.server.live = idle;
      await env.emit({ type: "agent_settled" });
      assert.deepEqual(env.hook.result.entryIds, ["call", "result", "final"]);
      assert.equal(env.hook.result.agentRunning, false);
      assert.equal(ends.length, 1);

      releaseCatchUp();
      releaseEnd();
      await settle();
      env.hook.flush();
      assert.deepEqual(env.hook.result.entryIds, ["call", "result", "final"]);
      assert.equal(env.hook.result.messages.filter((message) => message.role === "toolResult").length, 1);
      assert.equal(env.hook.result.agentRunning, false, "late running status cannot resurrect the run");
      releaseOldQueue();
      await settle();
      env.hook.flush();
      assert.deepEqual(env.hook.result.queuedMessages, { steering: [], followUp: [] }, "an older full-state read cannot restore the old queue");
      assert.equal(ends.length, 1);
    } finally {
      teardown(env);
    }
  });
}

test("reconnect recovers a run that ended offline and reports its completion once", async () => {
  const ends = [];
  const env = await setup({ onAgentEnd: (event) => ends.push(event) });
  try {
    await env.landStateRead();
    await env.emit({ type: "connected", isStreaming: true });
    await env.reconnect();
    env.server.entries = [["final", assistant("finished offline")]];
    env.server.live = idle;
    await env.emit({ type: "connected", isStreaming: false });
    mock.timers.tick(800);
    // Visibility/online reconciliation and the reconnect can confirm the same end.
    window.dispatchEvent(new Event("online"));
    await settle();
    env.hook.flush();
    assert.deepEqual(env.hook.result.entryIds, ["final"]);
    assert.equal(env.hook.result.agentRunning, false);
    assert.equal(ends.length, 1);
    await env.emit({ type: "agent_settled" }, { type: "message_end", message: env.server.entries[0][1] });
    assert.equal(env.hook.result.messages.length, 1);
    assert.equal(ends.length, 1);
  } finally {
    teardown(env);
  }
});

test("a command's prompt_done leaves a different active SDK run to report its own end", async () => {
  const ends = [];
  const env = await setup({ onAgentEnd: (event) => ends.push(event) });
  try {
    await env.landStateRead();
    await env.emit({ type: "connected", isStreaming: true }, { type: "agent_start" });
    await env.emit({ type: "prompt_done" }, { type: "prompt_done" });
    assert.equal(env.hook.result.agentRunning, true);
    assert.equal(ends.length, 1, "only one notification for the command stage");

    env.server.live = idle;
    env.server.entries = [["final", assistant("the SDK run's reply")]];
    await env.emit({ type: "agent_settled" }, { type: "agent_settled" });
    assert.equal(env.hook.result.agentRunning, false);
    assert.deepEqual(env.hook.result.entryIds, ["final"]);
    assert.equal(ends.length, 2, "the SDK run has its own single notification");
  } finally {
    teardown(env);
  }
});

test("a late idle confirmation from before another SDK run cannot settle that run", async () => {
  const ends = [];
  const env = await setup({ onAgentEnd: (event) => ends.push(event) });
  try {
    await env.landStateRead();
    await env.emit({ type: "connected", isStreaming: true });
    await env.reconnect();
    env.server.live = idle;
    await env.emit({ type: "connected", isStreaming: false });
    const releaseStatus = env.holdNext("status");
    mock.timers.tick(800);
    await settle();
    assert.equal(env.server.hold.status, undefined, "the idle reply is held in flight");
    env.server.live = { running: true, state: { isStreaming: true } };
    await env.emit({ type: "agent_start" }, { type: "queue_update", steering: ["new queue"], followUp: [] });
    releaseStatus();
    await settle();
    env.hook.flush();
    assert.equal(env.hook.result.agentRunning, true);
    assert.deepEqual(env.hook.result.queuedMessages.steering, ["new queue"]);
    assert.equal(ends.length, 0);

    env.server.live = idle;
    env.server.entries = [["final", assistant("new run finished")]];
    await env.emit({ type: "agent_end" }, { type: "agent_settled" });
    assert.deepEqual(env.hook.result.entryIds, ["final"]);
    assert.equal(env.hook.result.agentRunning, false);
    assert.equal(ends.length, 1);
  } finally {
    teardown(env);
  }
});
