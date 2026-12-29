import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// "Edit from here" keeps its target in page memory only, so the composer's text
// must not be stored meanwhile (#1718): after a reload, sending it would join
// the branch instead of forking from the edited message.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { clearDraft, flushStoredDrafts, setDraft } = await jiti.import("@/lib/draft-store");

const values = new Map();
const storage = {
  get length() { return values.size; },
  key: (index) => [...values.keys()][index] ?? null,
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: (key) => values.delete(key),
};
globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
Object.defineProperty(window, "localStorage", { configurable: true, get: () => storage });

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const storedText = () => JSON.parse(values.get("pi-web:draft:E") ?? "null")?.text ?? null;

test("a pending history edit keeps the session's draft out of storage until it is cancelled", async () => {
  globalThis.EventSource = class {
    readyState = 0;
    close() { this.readyState = 2; }
  };
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.startsWith("/api/sessions/E?")) {
      return json({ sessionId: "E", filePath: "/E.jsonl", leafId: "e1", tree: [], treeFormat: "summary", snapshotRevision: "r", context: { messages: [{ role: "user", content: "old", timestamp: 1 }], entryIds: ["e1"], oldestEntryId: null, hasMore: false } });
    }
    return json({ running: false, state: { isStreaming: false } });
  };

  setDraft("E", { value: "typed", images: [] });
  flushStoredDrafts();
  assert.equal(storedText(), "typed");

  const props = { session: { id: "E", cwd: "/project", path: "/E.jsonl", name: "E" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key,
    chatInputRef: { current: { prepareMessageReplacement: () => () => true } },
  };
  const hook = renderHook(useAgentSession, props);
  await settle();
  hook.flush();

  hook.result.handleEditContent({ role: "user", content: "old", timestamp: 1 }, "e1");
  hook.flush();
  assert.equal(hook.result.editEntryId, "e1");
  assert.equal(storedText(), null, "the stored copy goes when the edit starts");

  setDraft("E", { value: "rewritten", images: [] });
  flushStoredDrafts();
  assert.equal(storedText(), null);

  // The edit outlives the composer's remount within the page, and so does the hold.
  hook.unmount();
  const again = renderHook(useAgentSession, props);
  await settle();
  again.flush();
  assert.equal(again.result.editEntryId, "e1");
  setDraft("E", { value: "rewritten again", images: [] });
  flushStoredDrafts();
  assert.equal(storedText(), null);

  again.result.cancelEdit();
  again.flush();
  flushStoredDrafts();
  assert.equal(storedText(), "rewritten again", "a cancelled edit leaves an ordinary draft");
  again.unmount();
});

for (const [route, discard] of [["root", true], ["alternate", true], ["alternate", false]]) {
  test(`reopening ${route} only restores edits with a surviving draft (discard: ${discard})`, async (t) => {
    const sid = `edit-${route}-${discard}`;
    const key = route === "root" ? sid : `branch:${sid}:${route}`;
    const message = { role: "user", content: "old message", timestamp: 1 };
    const commands = [];
    const OriginalEventSource = globalThis.EventSource;
    globalThis.EventSource = class extends OriginalEventSource {
      constructor() {
        super();
        queueMicrotask(() => {
          if (this.readyState === 2) return;
          this.readyState = 1;
          this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId: sid }) });
        });
      }
    };
    t.after(() => { globalThis.EventSource = OriginalEventSource; });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
      if (url.startsWith(`/api/sessions/${sid}?`)) return json({
        sessionId: sid, filePath: `/${sid}.jsonl`, leafId: "old", tree: [], treeFormat: "summary",
        snapshotRevision: "r", branchBook: { current: route },
        context: { messages: [message], entryIds: ["old"], oldestEntryId: null, hasMore: false },
      });
      if (options?.body) commands.push(JSON.parse(options.body));
      return json({ success: true, data: { cancelled: true }, running: false, state: { isStreaming: false } });
    });
    const props = {
      session: { id: sid, cwd: "/project", path: `/${sid}.jsonl`, name: sid },
      newSessionCwd: null, newSessionDraftKey: null, t: (key) => key,
      chatInputRef: { current: { prepareMessageReplacement: () => () => true } },
    };
    const first = renderHook(useAgentSession, props);
    await settle();
    first.flush();
    assert.equal(first.result.composerDraftKey, key);
    await first.result.handleEditContent(message, "old");
    setDraft(key, { value: "rewritten", images: [] });
    first.flush();
    assert.equal(first.result.editEntryId, "old");
    if (discard) clearDraft(key);
    first.unmount();

    // Switching tabs remounts ChatWindow when returning to this session.
    const reopened = renderHook(useAgentSession, props);
    t.after(() => {
      reopened.result.cancelEdit?.();
      reopened.unmount();
      clearDraft(key);
    });
    await settle();
    reopened.flush();
    assert.equal(reopened.result.editEntryId, discard ? null : "old");
    if (!discard) return;

    setDraft(key, { value: "unrelated message", images: [] });
    reopened.rerender();
    // Make a resurrected edit observable at the RPC boundary, not just in the banner.
    props.chatInputRef.current = null;
    await reopened.result.handleSend("unrelated message");
    assert.equal(commands.some(({ type }) => type === "navigate_tree"), false);
    assert.equal(reopened.result.editEntryId, null);
    assert.equal(commands.find(({ type }) => type === "prompt")?.message, "unrelated message");
    assert.equal(commands.find(({ type }) => type === "prompt")?.expectedBranchId, route);
    setDraft(key, { value: "ordinary draft", images: [] });
    flushStoredDrafts();
    assert.equal(JSON.parse(values.get(`pi-web:draft:${key}`))?.text, "ordinary draft");
  });
}

const textMessage = { role: "user", content: "text edit", timestamp: 1 };
const imageMessage = {
  role: "user", timestamp: 2, content: [{ type: "text", text: "image edit" }, {
    type: "image", source: { type: "url", url: "/api/sessions/I/entries/image/user-image?blockIndex=1", media_type: "image/png", uploadBytes: 4 },
  }],
};
const imageResponse = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });

async function mountImageEdit(t) {
  let revision = "r";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === imageMessage.content[1].source.url) {
      // Intentionally resolve even after abort, to exercise the publishing guard.
      return new Promise((resolve) => requests.push({ resolve, signal: options.signal }));
    }
    if (url.startsWith("/api/sessions/I?")) return json({
      sessionId: "I", filePath: "/I.jsonl", leafId: "image", tree: [], treeFormat: "summary", snapshotRevision: revision,
      context: { messages: [textMessage, imageMessage], entryIds: ["text", "image"], oldestEntryId: null, hasMore: false },
    });
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    return json({ running: false, state: { isStreaming: false } });
  });
  globalThis.FileReader = class {
    async readAsDataURL(blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
      this.onload();
    }
  };
  t.after(() => { delete globalThis.FileReader; });
  const requests = [];
  const accepted = [];
  let allowPrepare = true;
  let allowReplace = true;
  const hook = renderHook(useAgentSession, {
    session: { id: "I", cwd: "/project", path: "/I.jsonl", name: "I" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key,
    chatInputRef: { current: { prepareMessageReplacement: () => allowPrepare ? (message) => {
      if (!allowReplace) return false;
      accepted.push(message);
      return true;
    } : undefined } },
  });
  t.after(() => hook.unmount());
  await settle();
  hook.flush();
  return {
    hook, accepted, requests,
    refusePrepare: () => { allowPrepare = false; },
    refuseReplace: () => { allowReplace = false; },
    refresh: async () => {
      revision = "replacement";
      hook.result.handleAgentEventRef.current({ type: "compaction_end", aborted: false, reason: "auto" });
      await settle();
      hook.flush();
    },
  };
}

test("a composer that refuses replacement does not select history for the next send", async (t) => {
  const { hook, accepted, requests, refusePrepare } = await mountImageEdit(t);
  refusePrepare();
  await hook.result.handleEditContent(textMessage, "text");
  await hook.result.handleEditContent(imageMessage, "image");
  hook.flush();
  assert.equal(hook.result.editEntryId, null);
  assert.deepEqual(accepted, []);
  assert.deepEqual(requests, []);
});

test("a failed image and a subsequently refused replacement both preserve the prior edit", async (t) => {
  const { hook, accepted, requests, refuseReplace } = await mountImageEdit(t);
  await hook.result.handleEditContent(textMessage, "text");
  hook.flush();
  const failed = hook.result.handleEditContent(imageMessage, "image");
  requests[0].resolve(new Response(null, { status: 404 }));
  await failed;
  hook.flush();
  assert.equal(hook.result.editEntryId, "text");
  assert.ok(hook.result.notices.some((notice) => notice.message === "files.imageLoadFailed"));
  const pending = hook.result.handleEditContent(imageMessage, "image");
  refuseReplace(); // the composer was changed while the upload was fetching
  requests[1].resolve(imageResponse());
  await pending;
  hook.flush();
  assert.equal(hook.result.editEntryId, "text");
  assert.deepEqual(accepted, [textMessage]);
});

test("only the current edit intent can prefill hydrated image bytes", async (t) => {
  const { hook, accepted, requests } = await mountImageEdit(t);
  const older = hook.result.handleEditContent(imageMessage, "image");
  await hook.result.handleEditContent(textMessage, "text");
  requests[0].resolve(imageResponse());
  await older;
  hook.flush();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(hook.result.editEntryId, "text");
  assert.deepEqual(accepted, [textMessage]);

  const current = hook.result.handleEditContent(imageMessage, "image");
  requests[1].resolve(imageResponse());
  await current;
  hook.flush();
  assert.equal(hook.result.editEntryId, "image");
  assert.deepEqual(accepted[1].content[1], { type: "image", data: "iVBORw==", mimeType: "image/png" });
});

test("a replacement history window cannot accept an image edit from the old window at the same leaf", async (t) => {
  const { hook, accepted, requests, refresh } = await mountImageEdit(t);
  const window = hook.result.historyWindowRef.current;
  const pending = hook.result.handleEditContent(imageMessage, "image");
  await refresh();
  assert.notEqual(hook.result.historyWindowRef.current, window);
  assert.equal(hook.result.activeLeafId, "image");
  requests[0].resolve(imageResponse());
  await pending;
  hook.flush();
  assert.equal(hook.result.editEntryId, null);
  assert.deepEqual(accepted, []);
});

test("a replacement session invalidates the pending edit even if its image fetch resolves", async (t) => {
  const { hook, accepted, requests } = await mountImageEdit(t);
  const pending = hook.result.handleEditContent(imageMessage, "image");
  hook.result.handleAgentEventRef.current({ type: "session_ended", sessionId: "I" });
  requests[0].resolve(imageResponse());
  await pending;
  hook.flush();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(hook.result.editEntryId, null);
  assert.deepEqual(accepted, []);
});
