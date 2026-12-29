import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// A prompt request that fails after it left the page (#1432). The composer was
// cleared before the request, so the text must not be lost; nothing is sent
// again either. A definite refusal (`prompt_rejected` + `accepted: false`) says
// it was not sent. A network error or a proxy's answer cannot say:
// - a steer or follow-up has no bubble, so its text comes back at once, with a
//   notice that the send is unconfirmed;
// - a normal send keeps its bubble, and its text comes back only once the
//   server is idle and a session read shows the prompt never arrived, or when
//   the page leaves it unsettled. An event of the run means it arrived.
// The text goes in front of what was typed since; another session's draft is
// left alone.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { clearDraft, getDraft, setDraft } = await jiti.import("@/lib/draft-store");
const { deleteSessionViewSnapshot, getSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");
const { locateHistoryEntry } = await jiti.import("@/lib/chat-lazy-load");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const image = { data: "AQID", mimeType: "image/png", previewUrl: "blob:image" };
const restoredImages = [{ data: "AQID", mimeType: "image/png" }];
const earlier = { role: "user", content: "earlier", timestamp: 1 };
const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
const outcomes = {
  network: () => { throw new TypeError("Failed to fetch"); },
  proxy503: () => new Response("Service Unavailable", { status: 503 }),
  rejected: () => json({ error: "Rejected by the server", code: "prompt_rejected", accepted: false }, 500),
  // proxy.ts, before any route: the page's sign-in ran out.
  signedOut: () => json({ error: "Authentication required", code: "signed_out" }, 401),
  accepted: () => json({ success: true, data: null }),
};

// Notices show their translation keys.
async function setup({ fresh = false, context, isReadingHistory, leafId = null, tree = [], viewedBranch } = {}) {
  const t = (key) => key;
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const sid = fresh ? "s1" : "A";
  const sources = [];
  const prompts = [];
  // What the server says: its run state, the session's context (and a branch's,
  // for the branch switch), whether status and session reads get through, how
  // the prompt request ends. A prompt "previous" is accepted at once.
  const server = {
    running: false,
    statusDown: false,
    readsDown: false,
    summaryStatus: 200,
    contextReads: [],
    context: context ?? (fresh ? { messages: [], entryIds: [] } : { messages: [earlier], entryIds: ["e1"] }),
    branchContext: null,
    currentBranch: viewedBranch,
    leafId,
    tree,
    leafChange: null,
    response: Promise.withResolvers(),
    outcome: "network",
  };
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
  const state = () => ({ running: server.running, state: { isStreaming: server.running, isPromptRunning: server.running } });
  globalThis.fetch = async (requestUrl, init = {}) => {
    const url = requestUrl.replace("?systemPrompt=0", "");
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url === "/api/agent/new") return json({ sessionId: sid });
    if (url.startsWith(`/api/sessions/${sid}/context?`)) {
      const params = new URLSearchParams(url.split("?")[1]);
      server.contextReads.push(Object.fromEntries(params));
      const page = server.historyPage ?? null;
      const gate = server.historyGates?.shift();
      if (gate) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return json({ context: page });
    }
    if (url.startsWith(`/api/sessions/${sid}?`)) {
      if (server.readsDown) throw new TypeError("Failed to fetch");
      if (server.summaryStatus !== 200) return json({}, server.summaryStatus);
      // The revision follows the file, as the server's: a prompt that never
      // arrived leaves it unchanged, and the hook then keeps its view's messages.
      const snapshotRevision = `r:${server.context.entryIds.join(",")}`;
      const snapshot = json({ sessionId: sid, filePath: `/${sid}.jsonl`, leafId: server.leafId, tree: server.tree, treeFormat: "summary", snapshotRevision, ...(viewedBranch ? { branchBook: { current: server.currentBranch } } : {}), context: { oldestEntryId: null, hasMore: false, ...server.context } });
      const gate = server.holdSummary;
      if (gate?.leafId === server.leafId) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return snapshot;
    }
    if (url === `/api/sessions/${sid}/state`) return json(state());
    if (url === `/api/agent/${sid}` && init.body) {
      const command = JSON.parse(init.body);
      if (command.type === "navigate_tree" && server.branchContext) {
        server.context = server.branchContext;
        server.leafId = command.targetId;
        return json({ success: true, data: { cancelled: false } });
      }
      if (command.type !== "prompt") return json({ success: true, data: null });
      prompts.push(command);
      if (command.expectedBranchId !== undefined && command.expectedBranchId !== server.currentBranch) {
        return json({ error: "The session branch has changed; the message was not sent", code: "prompt_rejected", accepted: false }, 409);
      }
      if (command.message === "previous") return json({ success: true, data: null });
      await server.response.promise;
      return outcomes[server.outcome]();
    }
    if (url === `/api/agent/${sid}`) {
      if (server.statusDown) throw new TypeError("Failed to fetch");
      return json(state());
    }
    return json({});
  };
  const chatInputRef = { current: null };
  const hook = renderHook(useAgentSession, fresh
    ? { session: null, newSessionCwd: "/project", newSessionDraftKey: "new:draft", t }
    : {
        session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t,
        onBranchDataChange: (_tree, _leaf, change) => { server.leafChange = change; },
        chatInputRef, isReadingHistory,
      });
  await settle();
  hook.flush();
  const connect = async (isStreaming = false) => {
    for (const source of sources) if (source.readyState === 0) source.emit({ type: "connected", sessionId: sid, isStreaming });
    await settle();
    hook.flush();
  };
  await connect();
  const tick = async (ms) => {
    for (let left = ms; left > 0; left -= 100) {
      mock.timers.tick(Math.min(100, left));
      await settle();
      hook.flush();
    }
  };
  const emit = async (event) => {
    sources.filter((source) => source.readyState === 1).at(-1)?.emit(event);
    await settle();
    hook.flush();
  };
  // Fails the request under way the given way, then lets the page react.
  const answer = async (outcome) => {
    server.outcome = outcome;
    server.response.resolve();
    await settle();
    hook.flush();
  };
  const notices = () => hook.result.notices.map(({ type, message }) => [type, message]);
  const isBubble = (message) => message.role === "user" && JSON.stringify(message.content).includes("first submission");
  const bubble = () => hook.result.messages.some(isBubble);
  // The session's cached view, which a read of an unchanged file keeps.
  const cachedBubble = () => Boolean(getSessionViewSnapshot(sid)?.messages.some(isBubble));
  let unmounted = false;
  const unmount = () => { if (!unmounted) { unmounted = true; hook.unmount(); } };
  const teardown = () => {
    unmount();
    for (const source of sources) source.close();
    mock.timers.reset();
    for (const key of ["A", "B", "s1", "new:draft", "parked-new:/project"]) clearDraft(key);
    // A cached view would open the next test's session on this one's messages.
    for (const key of ["A", "s1"]) deleteSessionViewSnapshot(key);
  };
  // The server goes away: every stream open or opening fails, as an unreachable server's do.
  const dropStreams = async () => {
    for (const source of sources) if (source.readyState !== 2) { source.readyState = 2; source.onerror?.(); }
    await settle();
    hook.flush();
  };
  return { hook, chatInputRef, sid, server, prompts, connect, tick, emit, answer, notices, bubble, cachedBubble, unmount, teardown, dropStreams };
}

async function withSetup(options, body) {
  const originalError = console.error;
  console.error = () => {};
  const env = await setup(options);
  try {
    setDraft("B", { value: "draft in B", images: [] });
    await body(env);
    assert.equal(getDraft("B").value, "draft in B", "another session's draft is left alone");
    assert.equal(env.prompts.filter(({ message }) => message !== "previous").length, 1, "nothing is sent again");
  } finally {
    console.error = originalError;
    env.teardown();
  }
}

// Sends "first submission" with an image and types "second draft" while the request is out.
async function sendNormal(env) {
  const sending = env.hook.result.handleSend("first submission", [image]);
  await settle();
  await env.connect();
  assert.equal(env.prompts.length, 1, "the prompt request is out");
  setDraft(env.sid, { value: "second draft", images: [] });
  return { sending };
}

for (const outcome of ["network", "proxy503"]) {
  test(`normal send, ${outcome}: the bubble stays, the text comes back once an idle server shows it never arrived`, async () => {
    await withSetup({}, async (env) => {
      const { sending } = await sendNormal(env);
      await env.answer(outcome);
      await sending;
      assert.equal(getDraft("A").value, "second draft", "no restore while it is unknown");
      assert.ok(env.bubble(), "the bubble stays, copyable");
      assert.deepEqual(env.notices(), []);

      await env.tick(1_000);
      assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
      assert.deepEqual(getDraft("A").images, restoredImages);
      assert.ok(!env.bubble(), "the bubble goes, though the read found the file unchanged");
      assert.ok(!env.cachedBubble(), "and the cached view loses it");
      assert.deepEqual(env.notices(), [["error", "chat.sendNotReceived"]]);

      await env.tick(30_000);
      assert.equal(getDraft("A").value, "first submission\n\nsecond draft", "restored once");
    });
  });
}

for (const [label, event, before] of [
  ["agent_start before the request failed", { type: "agent_start" }, true],
  ["prompt_done after the request failed", { type: "prompt_done" }, false],
  ["queue_update after the request failed", { type: "queue_update", steering: [], followUp: ["first submission"] }, false],
  ["its user message after the request failed", { type: "message_end", message: { role: "user", content: "first submission (expanded)" } }, false],
]) {
  test(`normal send: ${label} means it arrived, so nothing comes back`, async () => {
    await withSetup({}, async (env) => {
      const { sending } = await sendNormal(env);
      if (before) await env.emit(event);
      await env.answer("network");
      await sending;
      if (!before) await env.emit(event);
      await env.tick(30_000);
      env.unmount();
      assert.equal(getDraft("A").value, "second draft");
      assert.deepEqual(env.notices(), []);
    });
  });
}

test("normal send: a read that moved on past the send means it arrived, so nothing comes back", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("network");
    await sending;
    env.server.context = {
      messages: [earlier, { role: "user", content: [{ type: "text", text: "first submission" }, { type: "image", data: "AQID", mimeType: "image/png" }] }, { role: "assistant", content: [{ type: "text", text: "reply" }] }],
      entryIds: ["e1", "e2", "e3"],
    };
    await env.tick(30_000);
    env.unmount();
    assert.equal(getDraft("A").value, "second draft");
    assert.deepEqual(env.notices(), []);
  });
});

test("normal send: past the settle wait, coming back online reconciles and gives the text back", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    env.server.statusDown = true;
    await env.answer("network");
    await sending;
    await env.tick(25_000);
    assert.equal(getDraft("A").value, "second draft", "the settle wait gave up without knowing");
    assert.ok(env.bubble());

    env.server.statusDown = false;
    window.dispatchEvent(new Event("online"));
    await settle();
    env.hook.flush();
    await settle();
    env.hook.flush();
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(env.notices(), [["error", "chat.sendNotReceived"]]);
  });
});

test("normal send: switching away with the send unsettled gives the text back to its session's draft", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("proxy503");
    await sending;
    env.unmount();
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(getDraft("A").images, restoredImages);
    assert.ok(!env.cachedBubble(), "coming back shows no bubble beside the restored text");
  });
});

test("normal send: switching away after the run was seen to start gives nothing back", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.emit({ type: "agent_start" });
    await env.answer("network");
    await sending;
    env.unmount();
    assert.equal(getDraft("A").value, "second draft");
  });
});

for (const outcome of ["network", "signedOut"]) {
  test(`fresh composer: leaving it while the first prompt is out parks the text in its cwd (${outcome})`, async () => {
    await withSetup({ fresh: true }, async (env) => {
      const sending = env.hook.result.handleSend("first submission", [image]);
      await settle();
      await env.connect();
      assert.equal(env.prompts.length, 1);
      env.unmount();
      await env.answer(outcome);
      await sending;
      await settle();
      assert.equal(getDraft("parked-new:/project").value, "first submission");
      assert.deepEqual(getDraft("parked-new:/project").images, restoredImages);
      assert.equal(getDraft("s1"), null, "no draft under a session that has no row");
    });
  });
}

for (const mode of ["steer", "followUp"]) {
  for (const outcome of ["network", "proxy503"]) {
    test(`${mode}, ${outcome}: the text comes back at once as unconfirmed`, async () => {
      await withSetup({}, async (env) => {
        const sending = env.hook.result[mode === "steer" ? "handleSteer" : "handleFollowUp"]("first submission", [image]);
        await settle();
        setDraft("A", { value: "second draft", images: [] });
        await env.answer(outcome);
        await sending;
        assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
        assert.deepEqual(getDraft("A").images, restoredImages);
        assert.deepEqual(env.notices(), [["warning", "chat.sendUnconfirmed"]]);
      });
    });
  }

  test(`${mode}: a definite refusal gives the text back as failed`, async () => {
    await withSetup({}, async (env) => {
      const sending = env.hook.result[mode === "steer" ? "handleSteer" : "handleFollowUp"]("first submission", [image]);
      await settle();
      setDraft("A", { value: "second draft", images: [] });
      await env.answer("rejected");
      await sending;
      assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
      assert.deepEqual(env.notices(), [["error", "Rejected by the server"]]);
    });
  });

  test(`${mode}: a stale tab cannot queue its draft onto the new branch`, async () => {
    await withSetup({ viewedBranch: "old-branch" }, async (env) => {
      env.server.currentBranch = "new-branch";
      await env.emit({ type: "agent_start" });
      await env.emit({ type: "message_end", message: { role: "user", content: "other tab's question", timestamp: 10 } });
      await env.emit({ type: "user_message_entry", entryId: "other-tab-entry", timestamp: 10, branchId: "new-branch" });
      env.server.response.resolve();
      env.server.outcome = "accepted";
      await env.hook.result.handlePromptWithStreamingBehavior("queued draft", mode, [image]);
      env.hook.flush();
      assert.equal(env.prompts[0].expectedBranchId, "old-branch");
      assert.equal(env.prompts[0].streamingBehavior, mode);
      const key = "branch:A:old-branch";
      try {
        assert.deepEqual(getDraft(key), { value: "queued draft", images: restoredImages });
        assert.deepEqual(env.notices(), [["error", "The session branch has changed; the message was not sent"]]);
        assert.equal(getDraft("branch:A:new-branch"), null);
      } finally {
        clearDraft(key);
      }
    });
  });

  test(`${mode}: another page's delivery does not claim an outstanding edit`, async () => {
    const old = { role: "user", content: "old", timestamp: 3 };
    const env = await setup({ viewedBranch: "root", leafId: "a2", context: {
      messages: [earlier, reply("first answer"), old, reply("second answer")], entryIds: ["e1", "a1", "e2", "a2"],
    } });
    try {
      env.server.branchContext = { messages: [earlier, reply("first answer")], entryIds: ["e1", "a1"] };
      env.chatInputRef.current = { prepareMessageReplacement: () => () => true };
      await env.hook.result.handleEditContent(old, "e2");
      env.chatInputRef.current = null;
      env.hook.flush();
      const sending = env.hook.result.handleSend("same edit");
      await settle();
      assert.equal(env.prompts.length, 1);
      env.server.running = true;
      await env.emit({ type: "agent_start" });
      await env.emit({ type: "message_end", message: { role: "user", content: "same edit", timestamp: 10 } });
      await env.emit({ type: "user_message_entry", entryId: "other", timestamp: 10, branchId: "other", editSubmissionId: "other-tab" });
      assert.equal(env.hook.result.composerDraftKey, "A");
      env.server.outcome = "rejected";
      env.server.response.resolve();
      await sending;
      env.hook.flush();
      assert.equal(env.hook.result.composerDraftKey, "A");
      env.server.currentBranch = "other";
      await env.hook.result.handlePromptWithStreamingBehavior("do not cross", mode, [image]);
      env.hook.flush();
      assert.equal(env.prompts.at(-1).expectedBranchId, "root");
      assert.equal(getDraft("branch:A:other"), null);
    } finally {
      env.server.response.resolve();
      env.teardown();
    }
  });

  for (const deliveredText of ["rewritten question", "expanded by input extension"]) {
    test(`${mode}: editing the previous turn lets this page queue after delivery of "${deliveredText}"`, async () => {
      const oldQuestion = { role: "user", content: "second question", timestamp: 3 };
      const firstAnswer = reply("first answer");
      const env = await setup({ viewedBranch: "root", leafId: "a2", context: {
        messages: [earlier, firstAnswer, oldQuestion, reply("second answer")], entryIds: ["e1", "a1", "e2", "a2"],
      } });
      // The route can start at an SDK setting before the delivered user entry.
      const branchId = "new-setting-entry";
      const key = `branch:A:${branchId}`;
      try {
        env.server.branchContext = { messages: [earlier, firstAnswer], entryIds: ["e1", "a1"] };
        env.chatInputRef.current = { prepareMessageReplacement: () => () => true };
        await env.hook.result.handleEditContent(oldQuestion, "e2");
        env.chatInputRef.current = null;
        env.hook.flush();
        assert.equal(env.hook.result.editEntryId, "e2");
        env.server.outcome = "accepted";
        env.server.response.resolve();
        await env.hook.result.handleSend("rewritten question");
        assert.equal(env.prompts[0].message, "rewritten question");
        env.server.currentBranch = branchId;
        env.server.running = true;
        await env.emit({ type: "agent_start" });
        await env.emit({ type: "message_end", message: { role: "user", content: deliveredText, timestamp: 10 } });
        const { editSubmissionId } = env.prompts[0];
        assert.ok(editSubmissionId);
        await env.emit({ type: "user_message_entry", entryId: "rewritten-user-entry", timestamp: 10, branchId, editSubmissionId });
        const enqueue = env.hook.result[mode === "steer" ? "handleSteer" : "handleFollowUp"];
        await enqueue("queued for my edit");
        env.hook.flush();
        assert.equal(env.prompts[1]?.expectedBranchId, branchId);
        assert.equal(env.prompts[1]?.streamingBehavior, mode);
        assert.deepEqual(env.notices(), []);
        assert.equal(env.hook.result.composerDraftKey, key);

        env.server.currentBranch = "other-tab-route";
        await enqueue("stale draft", [image]);
        env.hook.flush();
        assert.equal(env.prompts[2]?.expectedBranchId, branchId);
        assert.deepEqual(getDraft(key), { value: "stale draft", images: restoredImages });
        assert.equal(getDraft("A"), null);
        assert.equal(getDraft("branch:A:other-tab-route"), null);
        assert.deepEqual(env.notices(), [["error", "The session branch has changed; the message was not sent"]]);

        // A new published summary takes over from the live edit route.
        await env.emit({ type: "agent_end" });
        assert.equal(env.hook.result.composerDraftKey, "branch:A:other-tab-route");
        assert.equal(getDraft(key)?.value, "stale draft");
      } finally {
        clearDraft(key);
        env.teardown();
      }
    });
  }

  test(`${mode}: an accepted prompt leaves the draft typed since alone`, async () => {
    await withSetup({}, async (env) => {
      const sending = env.hook.result[mode === "steer" ? "handleSteer" : "handleFollowUp"]("first submission", [image]);
      await settle();
      setDraft("A", { value: "second draft", images: [] });
      await env.answer("accepted");
      await sending;
      assert.equal(getDraft("A").value, "second draft");
      assert.deepEqual(env.notices(), []);
    });
  });
}

// The stream could not be opened, so the prompt request never started: nothing
// could have arrived, and no server is there to say it is idle.
test("normal send: a prompt that never left the page ends the run at once; the stream still shows another tab's run", async () => {
  const originalError = console.error;
  console.error = () => {};
  const env = await setup();
  try {
    env.server.statusDown = true;
    await env.dropStreams();
    const sending = env.hook.result.handleSend("first submission", [image]);
    await settle();
    await env.dropStreams();
    await sending;
    env.hook.flush();
    assert.equal(env.prompts.length, 0, "no prompt request went out");
    assert.equal(env.hook.result.agentRunning, false, "no run waits for a server that is away");
    assert.equal(getDraft("A").value, "first submission");
    assert.deepEqual(getDraft("A").images, restoredImages);
    assert.ok(!env.bubble());
    assert.equal(env.notices().length, 1);

    // The server comes back with a run another tab started.
    env.server.statusDown = false;
    await env.tick(5_000);
    await env.connect(true);
    assert.equal(env.hook.result.agentRunning, true, "the stream kept reconnecting and shows it");
    assert.equal(getDraft("A").value, "first submission", "restored once");
  } finally {
    console.error = originalError;
    env.teardown();
  }
});

test("fresh composer: a session made but a stream that cannot open ends the run at once", async () => {
  const originalError = console.error;
  console.error = () => {};
  const env = await setup({ fresh: true });
  try {
    env.server.statusDown = true;
    const sending = env.hook.result.handleSend("first submission", [image]);
    await settle();
    await env.dropStreams();
    await sending;
    env.hook.flush();
    assert.equal(env.prompts.length, 0);
    assert.equal(env.hook.result.agentRunning, false);
    assert.equal(getDraft("new:draft").value, "first submission");
    assert.ok(!env.bubble());
  } finally {
    console.error = originalError;
    env.teardown();
  }
});

test("normal send: a definite refusal gives the text back at once and drops the bubble", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("rejected");
    await sending;
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.ok(!env.bubble());
    assert.deepEqual(env.notices(), [["error", "Rejected by the server"]]);
  });
});

test("normal send: Pi Web's own sign-in refusal gives the text back at once, as a refusal does", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("signedOut");
    await sending;
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.ok(!env.bubble());
  });
});

// The same text earlier in the session is not the prompt arriving.
test("normal send: the same text sent before is not this prompt arriving", async () => {
  const sent = { role: "user", content: [{ type: "text", text: "first submission" }, { type: "image", data: "AQID", mimeType: "image/png" }] };
  await withSetup({ context: { messages: [sent, reply("an earlier reply")], entryIds: ["e1", "e2"] } }, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("network");
    await sending;
    await env.tick(1_000);
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(env.notices(), [["error", "chat.sendNotReceived"]]);
  });
});

test("normal send: after a branch switch, a send the server never got comes back", async () => {
  await withSetup({}, async (env) => {
    env.server.branchContext = { messages: [earlier, { role: "user", content: "other" }, reply("other reply")], entryIds: ["e1", "e4", "e5"] };
    await env.server.leafChange("e5");
    await settle();
    env.hook.flush();
    assert.equal(env.hook.result.activeLeafId, "e5");
    assert.deepEqual(env.hook.result.entryIds, ["e1", "e4", "e5"]);
    const { sending } = await sendNormal(env);
    await env.answer("network");
    await sending;
    await env.tick(1_000);
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(env.notices(), [["error", "chat.sendNotReceived"]]);
  });
});

test("editing does not send on another branch after a newer navigation supersedes its confirmation", async () => {
  const env = await setup();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    env.server.outcome = "accepted";
    env.server.response.resolve();
    env.server.holdSummary = { leafId: "e1", started, release };
    env.server.branchContext = { messages: [earlier], entryIds: ["e1"] };
    env.chatInputRef.current = { prepareMessageReplacement: () => () => true };
    env.hook.result.handleEditContent(earlier, "e1");
    env.chatInputRef.current = null;
    env.hook.flush();
    const sending = env.hook.result.handleSend("changed draft");
    await started.promise;
    env.server.branchContext = { messages: [earlier, reply("other branch")], entryIds: ["e1", "b2"] };
    await env.server.leafChange("b2");
    env.hook.flush();
    assert.equal(env.hook.result.activeLeafId, "b2");
    release.resolve();
    await sending;
    env.hook.flush();
    assert.deepEqual(env.prompts, [], "never send an edit into the user's newer branch");
    assert.equal(getDraft("A").value, "changed draft");
    assert.equal(env.hook.result.editEntryId, "e1");
    assert.equal(env.hook.result.activeLeafId, "b2");
  } finally {
    release.resolve();
    env.teardown();
  }
});

test("search paging: a branch miss leaves the cursor usable for a running session's deep hit", async () => {
  const env = await setup({ context: { messages: [reply("tail")], entryIds: ["tail"], oldestEntryId: "tail", hasMore: true } });
  try {
    await env.emit({ type: "agent_start" });
    const { loadContext, activeLeafId } = env.hook.result;
    let prepends = 0;
    const onPrepend = () => { prepends++; };
    assert.equal(await loadContext("A", activeLeafId, "tail", { through: "other-branch", onPrepend }), undefined);
    env.hook.flush();
    assert.deepEqual(env.hook.result.entryIds, ["tail"]);
    assert.equal(env.hook.result.historyCursor, "tail");
    assert.equal(prepends, 0);

    env.server.historyPage = { messages: [earlier], entryIds: ["deep"], oldestEntryId: "deep", hasMore: false, turnsBefore: 0 };
    await loadContext("A", activeLeafId, "tail", { through: "deep", onPrepend });
    env.hook.flush();
    assert.deepEqual(env.server.contextReads.map(({ before, through }) => [before, through]), [["tail", "other-branch"], ["tail", "deep"]]);
    assert.deepEqual(env.hook.result.entryIds, ["deep", "tail"]);
    assert.equal(env.hook.result.historyCursor, "deep");
    assert.equal(prepends, 1);
    assert.equal(env.hook.result.agentRunning, true);
  } finally {
    env.teardown();
  }
});

for (const change of ["same leaf", "branch switch", "second refresh"]) {
  test(`deep search with a pending through request: ${change}`, async () => {
    const tail = (id) => ({ messages: [reply(id)], entryIds: [id], oldestEntryId: id, hasMore: true });
    const gate = () => ({ started: Promise.withResolvers(), release: Promise.withResolvers() });
    const first = gate();
    const second = gate();
    const env = await setup({ context: tail("old") });
    try {
      const { loadContext, readHistorySearchPosition, handleBuiltinSlashCommand } = env.hook.result;
      env.server.historyGates = change === "second refresh" ? [first, second] : [first];
      env.server.historyPage = { messages: [reply("stale")], entryIds: ["deep"], oldestEntryId: "deep", hasMore: false };
      const signal = new AbortController().signal;
      const search = locateHistoryEntry("A", "deep", readHistorySearchPosition,
        ({ sid, leafId }, before) => loadContext(sid, leafId, before, { through: "deep", signal }), signal);
      await first.started.promise;
      if (change === "branch switch") {
        env.server.branchContext = tail("new");
        await env.server.leafChange("other-leaf");
      } else {
        env.server.context = tail("new");
        await handleBuiltinSlashCommand("/reload");
      }
      env.hook.flush();
      env.server.historyPage = { ...env.server.historyPage, messages: [reply("fresh")] };
      first.release.resolve();
      if (change === "second refresh") {
        await second.started.promise;
        env.server.context = tail("newer");
        await handleBuiltinSlashCommand("/reload");
        env.hook.flush();
        second.release.resolve();
      }
      const hit = await search;
      env.hook.flush();
      assert.deepEqual(env.server.contextReads.map(({ before, through }) => [before, through]),
        change === "branch switch" ? [["old", "deep"]] : [["old", "deep"], ["new", "deep"]]);
      if (change === "same leaf") {
        assert.deepEqual(hit, { window: readHistorySearchPosition().window, entries: 2 });
        assert.deepEqual(env.hook.result.entryIds, ["deep", "new"]);
        assert.deepEqual(env.hook.result.messages[0], reply("fresh"));
      } else {
        assert.equal(hit, undefined, "invalidation is not reported as a miss");
        assert.deepEqual(env.hook.result.entryIds, [change === "second refresh" ? "newer" : "new"]);
      }
    } finally {
      first.release.resolve();
      second.release.resolve();
      env.teardown();
    }
  });
}

for (const change of ["append", "external branch switch", "local branch selection of a descendant"]) {
  test(`deep search after run history changes leaf: ${change}`, async () => {
    const entryIds = Array.from({ length: 50 }, (_, i) => `e${i + 1}`);
    const tail = (ids) => ({ messages: ids.map(reply), entryIds: ids, oldestEntryId: ids[0], hasMore: true });
    const treeNode = (id, children = [], compressedEntryIds = []) => ({ entry: { id, type: "message" }, children, compressedEntryIds });
    // The old actual leaf is not a displayable message. Both new tails share
    // old visible entries; only the append has the actual old leaf as ancestor.
    const oldLeaf = "old-leaf";
    const env = await setup({ context: tail(entryIds), leafId: oldLeaf, tree: [treeNode("e50", [treeNode(oldLeaf)])] });
    const request = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      env.server.historyGates = [request];
      env.server.historyPage = tail(["stale"]);
      const { loadContext, readHistorySearchPosition } = env.hook.result;
      const signal = new AbortController().signal;
      const search = locateHistoryEntry("A", "deep", readHistorySearchPosition,
        ({ sid, leafId }, before) => loadContext(sid, leafId, before, { through: "deep", signal }), signal);
      await request.started.promise;
      const nextLeaf = "e51";
      const nextTail = tail([...entryIds.slice(1), nextLeaf]);
      env.server.tree = [treeNode("e50", change === "external branch switch"
        ? [treeNode(oldLeaf), treeNode(nextLeaf)]
        : [treeNode(nextLeaf, [], [oldLeaf])])];
      if (change === "local branch selection of a descendant") {
        env.server.branchContext = nextTail;
        await env.server.leafChange(nextLeaf);
      } else {
        await env.emit({ type: "agent_start" });
        env.server.context = nextTail;
        env.server.leafId = nextLeaf;
        await env.emit({ type: "agent_end" });
        await env.emit({ type: "agent_settled" });
      }
      env.hook.flush();
      assert.equal(env.hook.result.activeLeafId, nextLeaf);
      env.server.historyPage = tail(["deep"]);
      request.release.resolve();
      const hit = await search;
      env.hook.flush();
      const append = change === "append";
      assert.deepEqual(env.server.contextReads.map(({ leafId, before, through }) => [leafId, before, through]), append
        ? [[oldLeaf, "e1", "deep"], [nextLeaf, "e2", "deep"]]
        : [[oldLeaf, "e1", "deep"]]);
      if (append) assert.deepEqual(hit, { window: readHistorySearchPosition().window, entries: 51 });
      else assert.equal(hit, undefined);
      assert.deepEqual(env.hook.result.entryIds, append ? ["deep", ...nextTail.entryIds] : nextTail.entryIds);
    } finally {
      request.release.resolve();
      env.teardown();
    }
  });
}

test("reconnect summary preserves the reader's paged history when the new tail overlaps", async () => {
  const overlap = reply("overlap");
  const env = await setup({ context: { messages: [overlap], entryIds: ["e2"], oldestEntryId: "e2", hasMore: true }, isReadingHistory: () => true });
  try {
    env.server.historyPage = { messages: [earlier], entryIds: ["e1"], oldestEntryId: "e1", hasMore: false, turnsBefore: 0 };
    const { loadContext, activeLeafId } = env.hook.result;
    await loadContext("A", activeLeafId, "e2");
    env.hook.flush();
    await env.dropStreams();
    env.server.context = { messages: [overlap, reply("missed reply")], entryIds: ["e2", "e3"], oldestEntryId: "e2", hasMore: true };
    await env.tick(1_000);
    await env.connect();
    assert.deepEqual(env.hook.result.entryIds, ["e1", "e2", "e3"]);
    assert.equal(env.hook.result.historyCursor, "e1");
    assert.equal(env.hook.result.hasEarlierMessages, false);
    assert.deepEqual(getSessionViewSnapshot("A")?.loadedEntryIds, ["e1", "e2", "e3"]);
  } finally {
    env.teardown();
  }
});

for (const failure of ["network", "proxy503", "signedOut"]) {
  test(`reconnect summary: ${failure} distinguishes a missing answer from sign-in refusal`, async () => {
    const env = await setup();
    try {
      setDraft("A", { value: "unsent draft", images: [] });
      env.server.readsDown = failure === "network";
      env.server.summaryStatus = failure === "proxy503" ? 503 : failure === "signedOut" ? 401 : 200;
      await env.dropStreams();
      await env.tick(1_000);
      await env.connect();
      assert.deepEqual(env.hook.result.entryIds, ["e1"]);
      assert.equal(env.hook.result.error, failure === "signedOut" ? "Error: HTTP 401" : null);

      env.server.readsDown = false;
      env.server.summaryStatus = 200;
      env.server.context = { messages: [earlier, reply("missed reply")], entryIds: ["e1", "e2"] };
      await env.tick(1_000);
      assert.deepEqual(env.hook.result.entryIds, failure === "signedOut" ? ["e1"] : ["e1", "e2"]);
      assert.equal(getDraft("A").value, "unsent draft");
      assert.deepEqual(env.prompts, []);
    } finally {
      env.teardown();
    }
  });
}

test("normal send: when the previous run's reload failed, a send the server never got comes back as unconfirmed", async () => {
  await withSetup({}, async (env) => {
    // The same text as the previous prompt: the view already has it unsaved, the read has it saved.
    const first = env.hook.result.handleSend("first submission", [image]);
    await settle();
    await env.connect();
    await env.answer("accepted");
    await first;
    const previous = { role: "user", content: [{ type: "text", text: "first submission" }, { type: "image", data: "AQID", mimeType: "image/png" }] };
    await env.emit({ type: "agent_start" });
    await env.emit({ type: "message_end", message: previous });
    await env.emit({ type: "message_end", message: reply("prev reply") });
    env.server.context = { messages: [earlier, previous, reply("prev reply")], entryIds: ["e1", "e2", "e3"] };
    env.server.readsDown = true;
    await env.emit({ type: "agent_end" });
    await env.emit({ type: "agent_settled" });
    await env.emit({ type: "prompt_done" });
    await env.tick(200);
    env.server.readsDown = false;
    assert.equal(env.hook.result.agentRunning, false, "the previous run settled in the view");
    env.prompts.length = 0;
    env.server.response = Promise.withResolvers();

    const { sending } = await sendNormal(env);
    await env.answer("network");
    await sending;
    await env.tick(1_000);
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(env.notices(), [["warning", "chat.sendUnconfirmed"]], "the read moved on past what the view had saved");
  });
});

test("normal send: a session read that fails once the server is idle gives the text back as unconfirmed", async () => {
  await withSetup({}, async (env) => {
    const { sending } = await sendNormal(env);
    await env.answer("network");
    await sending;
    env.server.readsDown = true;
    await env.tick(1_000);
    assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
    assert.deepEqual(env.notices(), [["warning", "chat.sendUnconfirmed"]]);
    assert.ok(env.bubble(), "with no read, the view is stale and keeps the bubble");
  });
});

test("normal send: a command is never called not received", async () => {
  await withSetup({}, async (env) => {
    const sending = env.hook.result.handleSend("/deploy now");
    await settle();
    await env.connect();
    setDraft("A", { value: "second draft", images: [] });
    await env.answer("network");
    await sending;
    await env.tick(1_000);
    assert.equal(getDraft("A").value, "/deploy now\n\nsecond draft");
    assert.deepEqual(env.notices(), [["warning", "chat.sendUnconfirmed"]]);
  });
});

for (const outcome of ["network", "signedOut"]) {
  test(`normal send: switching away while the request is out gives the text back to its session's draft (${outcome})`, async () => {
    await withSetup({}, async (env) => {
      const { sending } = await sendNormal(env);
      env.unmount();
      assert.ok(env.cachedBubble(), "the view was cached with the request still out");
      await env.answer(outcome);
      await sending;
      await settle();
      assert.equal(getDraft("A").value, "first submission\n\nsecond draft");
      assert.deepEqual(getDraft("A").images, restoredImages);
      assert.ok(!env.cachedBubble(), "giving the text back takes the bubble out of the cached view");
    });
  });
}

test("fresh composer: still open, its text comes back once the idle server shows it never arrived", async () => {
  await withSetup({ fresh: true }, async (env) => {
    const sending = env.hook.result.handleSend("first submission", [image]);
    await settle();
    await env.connect();
    setDraft("new:draft", { value: "second draft", images: [] });
    await env.answer("proxy503");
    await sending;
    assert.equal(getDraft("new:draft").value, "second draft");
    await env.tick(1_000);
    assert.equal(getDraft("new:draft").value, "first submission\n\nsecond draft");
    assert.deepEqual(getDraft("new:draft").images, restoredImages);
    assert.deepEqual(env.notices(), [["error", "chat.sendNotReceived"]]);
  });
});
