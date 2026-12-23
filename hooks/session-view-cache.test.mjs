import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// Paging upward in a session widens the loaded window beyond the server's
// default tail. Switching away and back while the session's revision is
// unchanged must keep the wider window — with `messages`, `entryIds`, and the
// pagination cursor staying aligned both in hook state and in the cached view.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { getDraft, clearDraft } = await jiti.import("@/lib/draft-store");
const { deleteSessionViewSnapshot, getSessionViewSnapshot, setSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });

function setup() {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sources = [];
  const server = {
    entries: [
      ["e1", user("one")],
      ["e2", assistant("two")],
      ["e3", user("three")],
      ["e4", assistant("four")],
    ],
    branchEntries: [
      ["b1", user("branch-one")],
      ["b2", assistant("branch-two")],
    ],
    leafChange: null,
    hold: null,
    held: [],
    navigations: [],
    prompts: [],
    leafId: null,
    navigating: false,
    cancel: null,
    reject: null,
    failSummary: false,
    summaries: [],
  };

  const context = (slice, hasMore, turnsBefore) => ({
    messages: slice.map(([, message]) => message),
    entryIds: slice.map(([id]) => id),
    oldestEntryId: slice[0]?.[0] ?? null,
    hasMore,
    turnsBefore,
    thinkingLevel: "off",
    model: null,
  });

  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
  };

  // Capture the response at request time but release it at an explicit point
  // in the test. A signal may abort after the response is already in flight.
  const reply = (kind, body) => {
    if (server.hold !== kind) return json(body);
    server.hold = null;
    return new Promise((resolve) => server.held.push(() => resolve(json(body))));
  };
  const fail = () => new Response(JSON.stringify({ error: "refused" }), { status: 409 });
  const branch = (leafId) => leafId === server.branchEntries.at(-1)[0]
    ? server.branchEntries
    : server.entries;
  const release = () => {
    const pending = server.held.shift();
    assert.ok(pending, "the expected request is in flight");
    pending();
  };

  globalThis.fetch = async (requestUrl, options) => {
    const url = new URL(requestUrl, "http://pi.test");
    if (url.pathname.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.pathname === "/api/sessions/A") {
      const leafId = server.leafId ?? server.entries.at(-1)[0];
      const entries = branch(leafId);
      const start = Math.max(0, entries.length - 2);
      const ids = entries.map(([id]) => id).join(",");
      server.summaries.push({ leafId, force: url.searchParams.has("force") });
      if (server.failSummary) {
        server.failSummary = false;
        return fail();
      }
      return reply("session", {
        sessionId: "A",
        filePath: "/A.jsonl",
        leafId,
        tree: [],
        treeFormat: "summary",
        snapshotRevision: `r:${ids}`,
        context: context(entries.slice(start), start > 0, start > 0 ? 1 : 0),
      });
    }
    if (url.pathname === "/api/sessions/A/context") {
      const before = url.searchParams.get("before");
      const leafId = url.searchParams.get("leafId") ?? server.leafId ?? server.entries.at(-1)[0];
      const entries = branch(leafId);
      const end = before ? entries.findIndex(([id]) => id === before) : entries.length;
      assert.ok(end >= 0, `${before} is on the requested branch`);
      const start = Math.max(0, end - 2);
      return reply(before ? "page" : "context", {
        leafId,
        context: context(entries.slice(start, end), start > 0, start > 0 ? 1 : 0),
      });
    }
    if (url.pathname === "/api/agent/A" && options?.method === "POST") {
      const command = JSON.parse(options.body);
      if (command.type === "prompt") server.prompts.push(command);
      if (command.type === "navigate_tree") {
        const { targetId } = command;
        server.navigations.push(targetId);
        if (server.navigating || targetId === server.reject) return fail();
        server.navigating = true;
        const cancelled = targetId === server.cancel;
        try {
          const res = await reply("navigate", { success: true, data: { cancelled } });
          if (!cancelled) server.leafId = targetId;
          return res;
        } finally {
          server.navigating = false;
        }
      }
    }
    if (url.pathname === "/api/sessions/A/state") {
      return json({ running: false, state: { isStreaming: false, isPromptRunning: false } });
    }
    return json({ success: true, data: null });
  };

  const chatInputRef = { current: null };
  const mount = async () => {
    const hook = renderHook(useAgentSession, {
      session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" },
      newSessionCwd: null,
      newSessionDraftKey: null,
      t: (key) => key,
      onBranchDataChange: (_tree, _leaf, change) => { server.leafChange = change; },
      chatInputRef,
    });
    const flush = async () => { await settle(); hook.flush(); };
    await flush();
    const refresh = () => hook.result.handleAgentEventRef.current({ type: "compaction_end", aborted: false, reason: "auto" });
    return { hook, chatInputRef, flush, refresh };
  };

  const texts = (hook) => hook.result.messages.map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const cleanup = () => {
    for (const source of sources) source.close();
    mock.timers.reset();
    clearDraft("A");
    deleteSessionViewSnapshot("A");
  };

  return { server, mount, texts, cleanup, release };
}

const pageOlder = ({ hook }, options) => {
  const { activeLeafId, historyCursor, loadContext } = hook.result;
  return loadContext("A", activeLeafId, historyCursor, options);
};

test("paging upward survives a session switch without corrupting cached entry alignment", async () => {
  const env = setup();
  let first;
  let second;
  let third;
  try {
    first = await env.mount();
    assert.deepEqual(env.texts(first.hook), ["three", "four"]);
    assert.deepEqual(first.hook.result.entryIds, ["e3", "e4"]);
    assert.equal(first.hook.result.hasEarlierMessages, true);
    assert.equal(first.hook.result.earlierTurnCount, 1);

    await pageOlder(first);
    await first.flush();
    assert.deepEqual(env.texts(first.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(first.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(first.hook.result.hasEarlierMessages, false);

    // Switching away preserves the paged-in window in the view cache.
    first.hook.unmount();
    const afterFirstUnmount = getSessionViewSnapshot("A");
    assert.ok(afterFirstUnmount, "unmount keeps the paged-in snapshot");
    assert.deepEqual(afterFirstUnmount.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(afterFirstUnmount.messages.length, 4);
    assert.equal(afterFirstUnmount.oldestEntryId, "e1");
    assert.equal(afterFirstUnmount.hasMore, false);
    assert.equal(afterFirstUnmount.turnsBefore, 0);

    // Coming back runs a forced background read with the same revision; the
    // server only returns the default tail, so the cached snapshot must keep
    // its wider entryIds and cursor aligned with its messages.
    second = await env.mount();
    assert.deepEqual(env.texts(second.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(second.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(second.hook.result.hasEarlierMessages, false);

    const afterRefresh = getSessionViewSnapshot("A");
    assert.ok(afterRefresh, "background refresh keeps the snapshot");
    assert.equal(afterRefresh.messages.length, 4);
    assert.deepEqual(afterRefresh.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.deepEqual(afterRefresh.loadedEntryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(afterRefresh.oldestEntryId, "e1");
    assert.equal(afterRefresh.hasMore, false);
    assert.equal(afterRefresh.turnsBefore, 0);

    // A second round-trip keeps the exact same aligned window.
    second.hook.unmount();
    third = await env.mount();
    assert.deepEqual(env.texts(third.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(third.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(third.hook.result.hasEarlierMessages, false);
    third.hook.unmount();
  } finally {
    first?.hook.unmount();
    second?.hook.unmount();
    third?.hook.unmount();
    env.cleanup();
  }
});

test("unchanged background refresh never overwrites a wider cached snapshot with tail entryIds", async () => {
  const env = setup();
  let mounted;
  try {
    // Seed a wider cached snapshot directly, matching a session whose wider
    // window was already saved before remounting.
    setSessionViewSnapshot({
      sessionId: "A",
      revision: "r:e1,e2,e3,e4",
      messages: [user("one"), assistant("two"), user("three"), assistant("four")],
      entryIds: ["e1", "e2", "e3", "e4"],
      leafId: "e4",
      oldestEntryId: "e1",
      hasMore: false,
      turnsBefore: 0,
      summaryTree: [],
      thinkingLevel: "off",
      model: null,
      loadedEntryIds: ["e1", "e2", "e3", "e4"],
    });

    mounted = await env.mount();
    const cached = getSessionViewSnapshot("A");
    assert.ok(cached);
    assert.equal(cached.messages.length, cached.entryIds.length);
    assert.deepEqual(cached.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(cached.oldestEntryId, "e1");
    assert.equal(cached.hasMore, false);
    assert.equal(cached.turnsBefore, 0);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("a new server revision replaces the wider cached snapshot cleanly", async () => {
  const env = setup();
  let first;
  let second;
  try {
    first = await env.mount();
    await pageOlder(first);
    await first.flush();
    first.hook.unmount();
    assert.equal(getSessionViewSnapshot("A")?.entryIds.length, 4);

    // Server advances while the user was on another session.
    env.server.entries.push(["e5", user("five")], ["e6", assistant("six")]);
    second = await env.mount();
    assert.deepEqual(env.texts(second.hook), ["five", "six"]);
    assert.deepEqual(second.hook.result.entryIds, ["e5", "e6"]);
    const cached = getSessionViewSnapshot("A");
    assert.ok(cached);
    assert.equal(cached.messages.length, 2);
    assert.deepEqual(cached.entryIds, ["e5", "e6"]);
    assert.equal(cached.oldestEntryId, "e5");
    assert.equal(cached.hasMore, true);
  } finally {
    first?.hook.unmount();
    second?.hook.unmount();
    env.cleanup();
  }
});

test("confirmed navigation caches only the authoritative branch", async () => {
  const env = setup();
  let first;
  try {
    first = await env.mount();
    await env.server.leafChange("b2");
    await first.flush();
    assert.deepEqual(first.hook.result.entryIds, ["b1", "b2"]);
    first.hook.unmount();
    first = null;
    const cached = getSessionViewSnapshot("A");
    assert.equal(cached.leafId, "b2");
    assert.equal(cached.revision, "r:b1,b2");
    assert.deepEqual(cached.entryIds, ["b1", "b2"]);
  } finally {
    first?.hook.unmount();
    env.cleanup();
  }
});

for (const scenario of ["shared cursor", "A → B → A", "reload"]) {
  test(`a late page cannot change the window or cache after ${scenario}`, async () => {
    const env = setup();
    let mounted;
    try {
      // Both leaves have the same initial cursor: the split is after e3.
      env.server.branchEntries = [...env.server.entries.slice(0, 3), ["b2", assistant("branch-two")]];
      mounted = await env.mount();
      env.server.hold = "page";
      const startWindow = mounted.hook.result.historyWindowRef.current;
      const anchorPages = [];
      const onPrepend = (context) => anchorPages.push(context.entryIds);
      const page = pageOlder(mounted, { onPrepend });
      if (scenario === "reload") {
        // A rewrite changes the revision, but not the visible leaf or cursor.
        env.server.entries.unshift(["new", user("inserted")]);
        await mounted.hook.result.handleBuiltinSlashCommand("/reload");
        assert.equal(getSessionViewSnapshot("A").revision, "r:new,e1,e2,e3,e4");
      } else {
        await env.server.leafChange("b2");
        await mounted.flush();
        if (scenario === "A → B → A") await env.server.leafChange("e4");
      }
      await mounted.flush();
      const leaf = scenario === "shared cursor" ? "b2" : "e4";
      const ids = ["e3", leaf];
      assert.equal(mounted.hook.result.activeLeafId, leaf);
      assert.deepEqual(mounted.hook.result.entryIds, ids);
      assert.equal(mounted.hook.result.historyCursor, "e3");
      const cached = getSessionViewSnapshot("A");

      env.release();
      const result = await page;
      await mounted.flush();
      assert.deepEqual(mounted.hook.result.entryIds, ids);
      assert.deepEqual(env.texts(mounted.hook), ["three", leaf === "b2" ? "branch-two" : "four"]);
      assert.deepEqual(mounted.hook.result.data.context.entryIds, ids);
      assert.equal(mounted.hook.result.historyCursor, "e3");
      assert.equal(mounted.hook.result.hasEarlierMessages, true);
      assert.equal(mounted.hook.result.earlierTurnCount, 1);
      assert.equal(getSessionViewSnapshot("A"), cached);
      assert.equal(result, undefined);
      assert.notEqual(mounted.hook.result.historyWindowRef.current, startWindow);
      assert.deepEqual(anchorPages, [], "the rejected page cannot arm a scroll restore");

      // The same cursor is still usable by a new request for this window.
      assert.ok(await pageOlder(mounted, { onPrepend }));
      await mounted.flush();
      assert.deepEqual(anchorPages, [["e1", "e2"]]);
      assert.deepEqual(mounted.hook.result.entryIds, ["e1", "e2", ...ids]);
    } finally {
      mounted?.hook.unmount();
      env.cleanup();
    }
  });
}

for (const outcome of ["success", "cancel", "reject"]) {
  test(`rapid navigation serializes SDK writes and reconciles after ${outcome}`, async () => {
    const env = setup();
    let mounted;
    try {
      mounted = await env.mount();
      if (outcome !== "success") env.server[outcome] = "e4";
      env.server.hold = "navigate";
      const first = env.server.leafChange("b2");
      const second = env.server.leafChange("e4");
      mounted.refresh();
      await mounted.flush();
      assert.deepEqual(env.server.navigations, ["b2"], "second POST must wait for the first");
      assert.equal(env.server.summaries.length, 1, "no summary starts before navigation commits");
      assert.equal(mounted.hook.result.activeLeafId, "e4", "do not publish the target optimistically");
      if (outcome === "cancel") env.server.failSummary = true;
      env.release();
      await Promise.all([first, second]);
      await mounted.flush();
      const leaf = outcome === "success" ? "e4" : "b2";
      assert.deepEqual(env.server.navigations, ["b2", "e4"]);
      assert.equal(env.server.leafId, leaf);
      assert.equal(mounted.hook.result.activeLeafId, leaf);
      assert.deepEqual(mounted.hook.result.entryIds, outcome === "success" ? ["e3", "e4"] : ["b1", "b2"]);
      assert.equal(getSessionViewSnapshot("A").leafId, leaf);
      assert.equal(env.server.summaries.length, outcome === "cancel" ? 3 : 2);
    } finally {
      mounted?.hook.unmount();
      env.cleanup();
    }
  });
}

test("reselecting the shown branch during edit confirmation keeps the edit as a draft", async () => {
  const env = setup();
  let mounted;
  try {
    mounted = await env.mount();
    const { hook } = mounted;
    // A plain click on the shown leaf must not give navigate_tree the chance
    // to move a user/custom leaf to its parent.
    await env.server.leafChange("e4");
    assert.deepEqual(env.server.navigations, []);

    mounted.chatInputRef.current = { prepareMessageReplacement: () => () => true };
    hook.result.handleEditContent(user("three"), "e3");
    mounted.chatInputRef.current = null;
    await mounted.flush();
    env.server.hold = "session";
    const send = hook.result.handleSend("three, reworded");
    await mounted.flush();
    assert.equal(env.server.leafId, "e3", "the SDK finished the edit's write");
    assert.equal(hook.result.activeLeafId, "e4", "the edit's summary is still pending");

    await env.server.leafChange("e4");
    env.release();
    await send;
    await mounted.flush();
    assert.deepEqual(env.server.navigations, ["e3", "e4"]);
    assert.equal(env.server.leafId, "e4");
    assert.equal(hook.result.activeLeafId, "e4");
    assert.deepEqual(env.server.prompts, [], "the edited text was never sent to the other branch");
    assert.equal(hook.result.editEntryId, "e3");
    assert.equal(getDraft("A")?.value, "three, reworded");
  } finally {
    mounted?.hook.result.cancelEdit?.();
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("pending cache freshness cannot stamp an old revision onto the selected branch", async () => {
  const env = setup();
  let first;
  let second;
  let third;
  try {
    first = await env.mount();
    await pageOlder(first);
    await first.flush();
    first.hook.unmount();
    first = null;

    env.server.hold = "session";
    second = await env.mount();
    assert.deepEqual(second.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    await env.server.leafChange("b2");
    await second.flush();
    env.release();
    await second.flush();
    assert.equal(second.hook.result.activeLeafId, "b2");
    assert.deepEqual(second.hook.result.entryIds, ["b1", "b2"]);
    second.hook.unmount();
    second = null;
    assert.equal(getSessionViewSnapshot("A").revision, "r:b1,b2");

    third = await env.mount();
    assert.deepEqual(third.hook.result.entryIds, ["b1", "b2"]);
  } finally {
    first?.hook.unmount();
    second?.hook.unmount();
    third?.hook.unmount();
    env.cleanup();
  }
});

test("a newer normal summary outranks a delayed forced freshness read", async () => {
  const env = setup();
  let mounted;
  try {
    env.server.hold = "session";
    mounted = await env.mount();
    assert.deepEqual(env.server.summaries, [{ leafId: "e4", force: true }]);
    env.server.entries.push(["e5", user("five")]);
    mounted.refresh();
    await mounted.flush();
    assert.deepEqual(mounted.hook.result.entryIds, ["e4", "e5"]);
    const snapshot = getSessionViewSnapshot("A");

    env.release();
    await mounted.flush();
    assert.deepEqual(mounted.hook.result.entryIds, ["e4", "e5"]);
    assert.equal(mounted.hook.result.historyCursor, "e4");
    assert.equal(getSessionViewSnapshot("A"), snapshot);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("a failed newer summary does not discard an older usable one", async () => {
  const env = setup();
  let mounted;
  try {
    env.server.hold = "session";
    mounted = await env.mount();
    env.server.failSummary = true;
    mounted.refresh();
    await mounted.flush();
    assert.ok(mounted.hook.result.error);

    env.release();
    await mounted.flush();
    assert.equal(mounted.hook.result.error, null);
    assert.deepEqual(mounted.hook.result.entryIds, ["e3", "e4"]);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("/reload starts a post-command summary even with a normal read in flight", async () => {
  const env = setup();
  let mounted;
  try {
    mounted = await env.mount();
    env.server.hold = "session";
    mounted.refresh();
    assert.equal(env.server.summaries.length, 2);
    env.server.entries.push(["e5", user("five")]);
    await mounted.hook.result.handleBuiltinSlashCommand("/reload");
    await mounted.flush();
    assert.equal(env.server.summaries.length, 3);
    assert.deepEqual(mounted.hook.result.entryIds, ["e4", "e5"]);

    env.release();
    await mounted.flush();
    assert.deepEqual(mounted.hook.result.entryIds, ["e4", "e5"]);
    assert.equal(getSessionViewSnapshot("A").leafId, "e5");
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("an aborted page leaves its cursor usable for retry", async () => {
  const env = setup();
  let mounted;
  try {
    mounted = await env.mount();
    const controller = new AbortController();
    const cached = getSessionViewSnapshot("A");
    env.server.hold = "page";
    const page = pageOlder(mounted, { signal: controller.signal });
    controller.abort();
    env.release();
    assert.equal(await page, undefined);
    await mounted.flush();
    assert.deepEqual(mounted.hook.result.entryIds, ["e3", "e4"]);
    assert.equal(mounted.hook.result.historyCursor, "e3");
    assert.equal(getSessionViewSnapshot("A"), cached);
    assert.ok(await pageOlder(mounted));
    await mounted.flush();
    assert.deepEqual(mounted.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("a snapshot cached while the first read is in flight does not blank the chat", async () => {
  const env = setup();
  let mounted;
  try {
    // The sidebar gave up waiting for its read-ahead and opened the session;
    // that read lands in the cache after the chat mounted and before the
    // chat's own read returns, with the same revision.
    const serverFetch = globalThis.fetch;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async (requestUrl) => {
      const response = await serverFetch(requestUrl);
      if (new URL(requestUrl, "http://pi.test").pathname === "/api/sessions/A") await held;
      return response;
    };
    const mounting = env.mount();
    await settle();
    setSessionViewSnapshot({
      sessionId: "A",
      revision: "r:e1,e2,e3,e4",
      messages: [user("three"), assistant("four")],
      entryIds: ["e3", "e4"],
      leafId: "e4",
      oldestEntryId: "e3",
      hasMore: true,
      turnsBefore: 1,
      summaryTree: [],
      thinkingLevel: "off",
      model: null,
      loadedEntryIds: ["e3", "e4"],
    });
    release();
    mounted = await mounting;
    await mounted.flush();
    assert.deepEqual(env.texts(mounted.hook), ["three", "four"]);
    assert.deepEqual(mounted.hook.result.entryIds, ["e3", "e4"]);
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});
