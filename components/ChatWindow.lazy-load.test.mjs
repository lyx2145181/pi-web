import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createJiti } from "jiti";
import { ChatHistoryPaging, locateHistoryEntry, messagesAddedAbove, onHistorySentinel } from "../lib/chat-lazy-load.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { RowsAboveAnchor } = await jiti.import("./ChatWindow.tsx");

const settled = () => new Promise((resolve) => setImmediate(resolve));

function mount(hasEarlierMessages = true) {
  let window = 0;
  const loads = [];
  const paging = new ChatHistoryPaging(() => window);
  const observe = (cursor) => {
    const owner = window;
    paging.syncCursor(owner, cursor);
    return (reports = [true]) => onHistorySentinel(reports.map((isIntersecting) => ({ isIntersecting })), {
      paging, window: owner, hasEarlierMessages, historyCursor: cursor,
      sessionId: () => "a",
      loadOlderPage: (sid, before) => paging.loadPage(owner, before, () => (
        new Promise((resolve) => loads.push({ sid, before, resolve }))
      )),
    });
  };
  return {
    loads, paging, observe,
    cursors: () => loads.map(({ before }) => before),
    reachTop: observe("older"),
    replace: () => { window++; return observe("older"); },
  };
}

test("only an older page put above unchanged messages is deferred", () => {
  const messages = Object.fromEntries(["a", "b", "c", "d", "e"].map((id) => [id, { id }]));
  const history = (...ids) => ({ messages: ids.map((id) => messages[id]), entryIds: ids });
  const shown = history("c", "d");
  assert.equal(messagesAddedAbove(shown, history("a", "b", "c", "d")), 2);
  assert.equal(messagesAddedAbove(shown, shown), 0);
  assert.equal(messagesAddedAbove(shown, history("a", "b", "c", "d", "e")), 0, "a new message below lands at once");
  assert.equal(messagesAddedAbove(shown, history("a", "b", "c", "e")), 0, "another branch");
  assert.equal(messagesAddedAbove(shown, history("a", "b")), 0, "none of them left");
  assert.equal(messagesAddedAbove(shown, { ...history("a", "c", "d"), messages: [messages.a, messages.c, { id: "d" }] }), 0, "read again");
  assert.equal(messagesAddedAbove(history(), history("a", "b")), 0, "the first messages");
});

test("with every message loaded, reaching the top does nothing", () => {
  const chat = mount(false);
  chat.reachTop();
  assert.deepEqual(chat.cursors(), []);
});

test("a batched observer callback acts on its last report", () => {
  const chat = mount();
  chat.reachTop([true, false]);
  assert.deepEqual(chat.cursors(), []);
  chat.reachTop([false, true]);
  assert.equal(chat.loads[0].sid, "a");
  assert.deepEqual(chat.cursors(), ["older"]);
});

test("skips a duplicate report before the next cursor renders, but retries a failed page", async () => {
  const chat = mount();
  chat.reachTop();
  chat.loads[0].resolve(undefined);
  await settled();
  chat.reachTop();
  assert.deepEqual(chat.cursors(), ["older", "older"]);
  chat.loads[1].resolve({ oldestEntryId: "oldest" });
  await settled();
  chat.reachTop();
  assert.deepEqual(chat.cursors(), ["older", "older"]);
  chat.observe("oldest")();
  assert.deepEqual(chat.cursors(), ["older", "older", "oldest"]);
});

test("a replacement window may request the same cursor; the old observer and request cannot affect it", async () => {
  const chat = mount();
  chat.reachTop();
  const reachNewTop = chat.replace();
  chat.reachTop();
  reachNewTop();
  assert.deepEqual(chat.cursors(), ["older", "older"]);
  chat.loads[0].resolve(undefined);
  await settled();
  reachNewTop();
  assert.deepEqual(chat.cursors(), ["older", "older"]);
  assert.equal(chat.paging.isLoading(1), true);
  chat.loads[1].resolve({ oldestEntryId: "oldest" });
  await settled();
  reachNewTop();
  assert.deepEqual(chat.cursors(), ["older", "older"]);
});

function transcript() {
  const container = { scrollTop: 0, scrollHeight: 4000, clientHeight: 600, getBoundingClientRect: () => ({ top: 100 }) };
  const rows = { children: [] };
  const row = (entryId, top, bottom) => ({
    dataset: { entryId }, classList: { contains: () => false }, getBoundingClientRect: () => ({ top, bottom }),
  });
  let prev = { shown: { from: 0, cursor: "older", entryIds: ["c", "d"] }, window: 0, locating: false,
    container: { current: container }, rows: { current: rows } };
  function commit(next, mutate = () => {}) {
    const anchor = new RowsAboveAnchor(next);
    const snapshot = anchor.getSnapshotBeforeUpdate(prev);
    mutate();
    anchor.componentDidUpdate(prev, null, snapshot);
    prev = next;
  }
  return { container, rows, row, commit, props: prev };
}

test("anchors only the committed prepend, using where the reader scrolled while it was deferred", () => {
  const { container, rows, row, commit, props } = transcript();
  rows.children = [row("c", 90, 300)];
  container.scrollTop = 70;
  commit(props, () => { container.scrollHeight = 4400; }); // data landed, old rows still shown
  assert.equal(container.scrollTop, 70);
  container.scrollTop = 120;
  rows.children = [row("d", 80, 350)];
  const next = { ...props, shown: { from: 0, cursor: null, entryIds: ["a", "b", "c", "d"] } };
  commit(next, () => {
    rows.children = [row("d", 2080, 2350)]; // React rebuilt the row; the id keeps the right offset
    container.scrollHeight = 6600;
  });
  assert.equal(container.scrollTop, 2120); // +2000 above, not the total height delta
  commit(next, () => { container.scrollHeight = 6700; });
  assert.equal(container.scrollTop, 2120);
});

test("tail-first and inherited history expansions preserve the visible entry without another page", () => {
  const { container, rows, row, commit, props } = transcript();
  const entryIds = ["a", "b", "c", "d"];
  commit({ ...props, shown: { from: 2, cursor: "older", entryIds } });
  rows.children = [row("c", 115, 400)];
  commit({ ...props, shown: { from: 0, cursor: "older", entryIds } }, () => {
    rows.children = [row("c", 2115, 2400)];
  });
  assert.equal(container.scrollTop, 2000);
});

test("a replacement window, an explicit location and an empty page do not restore a stale viewport", () => {
  for (const changes of [{ window: 1 }, { locating: true }, { empty: true }]) {
    const { container, rows, row, commit, props } = transcript();
    container.scrollTop = 120;
    rows.children = [row("c", 95, 300)];
    const shown = { from: 0, cursor: null, entryIds: changes.empty ? ["c", "d"] : ["a", "b", "c", "d"] };
    commit({ ...props, ...changes, shown }, () => { rows.children = [row("c", 2095, 2300)]; });
    assert.equal(container.scrollTop, 120);
  }
});

test("locates a branch entry below the current cursor, without navigating to that entry", async () => {
  const base = { sid: "session", leafId: "working-tip", navigation: 7, window: 3, entryIds: ["recent"], before: "older", hasMore: true };
  let position = base;
  const hit = await locateHistoryEntry("session", "handoff", () => position, async (request, cursor) => {
    assert.equal(cursor, "older");
    assert.equal(request.leafId, "working-tip");
    position = { ...base, entryIds: ["handoff", "recent"], before: null, hasMore: false };
    return position;
  }, new AbortController().signal);
  assert.equal(hit?.window, 3);
  assert.equal(position.leafId, "working-tip");
  const invalid = await locateHistoryEntry("session", "save", () => position = { ...position, before: "older", hasMore: true }, async () => {
    position = { ...base, navigation: 8, window: 4, entryIds: ["save"] };
    return position;
  }, new AbortController().signal);
  assert.equal(invalid, undefined);
});

async function locateAfterLeafReplacement(t, { loadedOldLeaf = false, navigateDuringProof = false, sibling = false, replaceAgain = false, targetAlreadyLoaded = false } = {}) {
  const old = { sid: "session", leafId: "e98", window: 1, navigation: 7, entryIds: ["e49", "e98"], before: "e49", hasMore: true };
  const leaf = sibling ? "side100" : "e100";
  const replacement = {
    ...old, leafId: leaf, window: 2, before: targetAlreadyLoaded ? "e20" : "e51",
    entryIds: [...(targetAlreadyLoaded ? ["e20"] : []), "e51", "e97", ...(loadedOldLeaf ? ["e98"] : []), leaf],
    // A v0.27 summary can count 100 compressed IDs without exposing e98.
    tree: [{ entry: { id: leaf }, compressedEntryIds: ["e0"], compressedCount: 100, children: [] }],
  };
  let position = old;
  const loads = [];
  const signal = new AbortController().signal;
  const proof = t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(path, `/api/sessions/session/context?leafId=${leaf}&ancestor=e98`);
    assert.equal(options.signal, signal);
    if (navigateDuringProof) position = { ...replacement, navigation: 8, window: 3 };
    return Response.json({ leafId: leaf, hasAncestor: !sibling });
  });
  const result = await locateHistoryEntry("session", "e20", () => position, async (request, cursor) => {
    loads.push([request.leafId, cursor]);
    if (request === old) {
      position = replacement;
      return undefined; // the first page arrived after its window was replaced
    }
    if (replaceAgain) {
      position = { ...replacement, window: 3, leafId: "e102" };
      return undefined;
    }
    return { entryIds: ["e20"] };
  }, signal);
  return { result, loads, proofs: proof.mock.callCount() };
}

test("a replacement whose visible entries contain the previous leaf needs no extra proof", async (t) => {
  assert.deepEqual(await locateAfterLeafReplacement(t, { loadedOldLeaf: true }), {
    result: { window: 2 }, loads: [["e98", "e49"], ["e100", "e51"]], proofs: 0,
  });
});

test("if summary and loaded entries omit the old leaf, an ancestry proof permits one retry", async (t) => {
  assert.deepEqual(await locateAfterLeafReplacement(t), {
    result: { window: 2 }, loads: [["e98", "e49"], ["e100", "e51"]], proofs: 1,
  });
});

test("overlapping sibling history cannot locate even a target already in the new window", async (t) => {
  assert.deepEqual(await locateAfterLeafReplacement(t, { sibling: true, targetAlreadyLoaded: true }), {
    result: undefined, loads: [["e98", "e49"]], proofs: 1,
  });
});

test("an affirmative proof is stale after navigation, even to the same leaf", async (t) => {
  assert.deepEqual(await locateAfterLeafReplacement(t, { navigateDuringProof: true }), {
    result: undefined, loads: [["e98", "e49"]], proofs: 1,
  });
});

test("a second replacement does not request another proof or another page", async (t) => {
  assert.deepEqual(await locateAfterLeafReplacement(t, { replaceAgain: true }), {
    result: undefined, loads: [["e98", "e49"], ["e100", "e51"]], proofs: 1,
  });
});
