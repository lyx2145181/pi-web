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
const { deleteSessionViewSnapshot, getSessionViewSnapshot, setSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");
const { prefetchSessionView } = await jiti.import("@/lib/session-view-prefetch");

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
    leafId: null,
    hold: null,
    held: [],
    /** The revision each read of the session said is on screen. */
    reads: [],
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
      const known = url.searchParams.get("known");
      server.reads.push(known);
      if (known === `r:${ids}`) return reply("session", { sessionId: "A", unchanged: true, filePath: "/A.jsonl", leafId, snapshotRevision: known, toolNames: ["read"] });
      return reply("session", {        sessionId: "A",
        filePath: "/A.jsonl",
        leafId,
        tree: [],
        treeFormat: "summary",
        snapshotRevision: `r:${ids}`,
        branchBook: { routes: [], current: entries === server.branchEntries ? "branch" : "root", trunk: "root", previous: null, marks: [] },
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
      if (command.type === "navigate_tree") {
        const { targetId } = command;
        server.leafId = targetId;
        return json({ success: true, data: { cancelled: false } });
      }
    }
    if (url.pathname === "/api/sessions/A/state") {
      return json({ running: false, state: { isStreaming: false, isPromptRunning: false } });
    }
    return json({ success: true, data: null });
  };

  const mount = async () => {
    const hook = renderHook(useAgentSession, {
      session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" },
      newSessionCwd: null,
      newSessionDraftKey: null,
      t: (key) => key,
      onBranchDataChange: (_tree, _leaf, change) => { server.leafChange = change; },
    });
    const flush = async () => { await settle(); hook.flush(); };
    await flush();
    return { hook, flush };
  };

  const texts = (hook) => hook.result.messages.map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const cleanup = () => {
    for (const source of sources) source.close();
    mock.timers.reset();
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


test("a late complete history read cannot overwrite the newly selected branch", async () => {
  const env = setup();
  let mounted;
  const serverFetch = globalThis.fetch;
  let releaseBody;
  let markBodyHeld;
  try {
    mounted = await env.mount();
    assert.deepEqual(env.texts(mounted.hook), ["three", "four"]);
    const gate = new Promise((resolve) => { releaseBody = resolve; });
    const bodyHeld = new Promise((resolve) => { markBodyHeld = resolve; });
    let holdNext = true;
    globalThis.fetch = async (requestUrl, options) => {
      const url = new URL(requestUrl, "http://pi.test");
      if (holdNext && url.pathname === "/api/sessions/A" && (options?.method ?? "GET") === "GET") {
        holdNext = false;
        const response = await serverFetch(requestUrl, options);
        const body = await response.text();
        let controller;
        const stream = new ReadableStream({ start(streamController) { controller = streamController; } });
        void gate.then(() => {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        });
        markBodyHeld();
        return new Response(stream, { status: response.status, headers: { "Content-Type": "application/json" } });
      }
      return serverFetch(requestUrl, options);
    };

    // A normal full read starts on the old branch; its headers arrive, its body waits.
    mounted.hook.result.handleAgentEventRef.current?.({ type: "compaction_end", aborted: false, reason: "auto" });
    await bodyHeld;
    await settle();
    mounted.flush();

    // The user selects the other branch before that body arrives.
    assert.equal(await mounted.hook.result.handleNavigate("b2"), true);
    await mounted.flush();
    assert.equal(mounted.hook.result.activeLeafId, "b2");
    assert.deepEqual(mounted.hook.result.entryIds, ["b1", "b2"]);
    assert.deepEqual(env.texts(mounted.hook), ["branch-one", "branch-two"]);
    const snapshot = getSessionViewSnapshot("A");
    const historyWindow = mounted.hook.result.historyWindowRef.current;

    // The old complete history now resolves: it must not publish over the new branch.
    releaseBody();
    await settle();
    mounted.flush();
    assert.equal(mounted.hook.result.activeLeafId, "b2");
    assert.deepEqual(mounted.hook.result.entryIds, ["b1", "b2"]);
    assert.deepEqual(env.texts(mounted.hook), ["branch-one", "branch-two"]);
    assert.equal(mounted.hook.result.historyWindowRef.current, historyWindow);
    assert.deepEqual(getSessionViewSnapshot("A"), snapshot);
    assert.equal(mounted.hook.result.error, null);
  } finally {
    releaseBody?.();
    globalThis.fetch = serverFetch;
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("coming back to a session names what is on screen, and is not sent it again", async () => {
  const env = setup();
  let first;
  let second;
  let third;
  try {
    first = await env.mount();
    await pageOlder(first);
    await first.flush();
    first.hook.unmount();

    second = await env.mount();
    assert.deepEqual(env.server.reads, [null, "r:e1,e2,e3,e4"]);
    assert.deepEqual(env.texts(second.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(second.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(second.hook.result.sessionStats?.sessionFile, "/A.jsonl", "what the cache does not hold comes with the short answer");
    assert.equal(second.hook.result.data?.branchBook?.current, "root");
    assert.equal(getSessionViewSnapshot("A")?.branchBook?.current, "root");
    second.hook.unmount();

    // A run went on elsewhere: the answer is whole again.
    env.server.entries.push(["e5", user("five")]);
    third = await env.mount();
    assert.deepEqual(env.server.reads.slice(2), ["r:e1,e2,e3,e4"]);
    assert.deepEqual(env.texts(third.hook), ["four", "five"]);
  } finally {
    third?.hook.unmount();
    env.cleanup();
  }
});

test("a late unchanged reply cannot restore the branch that was on screen at mount", async () => {
  const env = setup();
  let mounted;
  try {
    await prefetchSessionView("A");
    assert.equal(getSessionViewSnapshot("A")?.branchBook?.current, "root");
    env.server.hold = "session";
    mounted = await env.mount();
    assert.deepEqual(env.server.reads, [null, "r:e1,e2,e3,e4"]);
    assert.equal(mounted.hook.result.data?.branchBook?.current, "root");

    assert.equal(await mounted.hook.result.handleNavigate("b2"), true);
    await mounted.flush();
    const snapshot = getSessionViewSnapshot("A");
    const window = mounted.hook.result.historyWindowRef.current;
    assert.equal(snapshot?.branchBook?.current, "branch");
    assert.equal(env.server.reads.at(-1), null, "navigation confirms with an authoritative full read");

    env.release();
    await mounted.flush();
    assert.equal(mounted.hook.result.activeLeafId, "b2");
    assert.equal(mounted.hook.result.data?.branchBook?.current, "branch");
    assert.deepEqual(mounted.hook.result.entryIds, ["b1", "b2"]);
    assert.equal(mounted.hook.result.historyWindowRef.current, window);
    assert.deepEqual(getSessionViewSnapshot("A"), snapshot);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});
