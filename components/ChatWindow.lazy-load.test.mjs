import assert from "node:assert/strict";
import test from "node:test";

const { ChatHistoryPaging, onHistorySentinel } = await import("../lib/chat-lazy-load.ts");

// The observer, the hook's accepted-page callback, and the layout restore can
// run at different times. Keep them separate so tests can change the window in between.
function mount({ hasEarlierMessages = true } = {}) {
  let window = 0;
  let visibleCount = 50;
  const loads = [];
  const container = { scrollHeight: 4000, scrollTop: 0 };
  const paging = new ChatHistoryPaging(() => window);
  const loadOlderPage = (owner, sid, before) => paging.loadPage(owner, before, (onPrepend) => (
    new Promise((resolve) => loads.push({ sid, before, onPrepend, resolve }))
  ), container);
  const observe = (cursor) => {
    const owner = window;
    paging.syncCursor(owner, cursor);
    return () => onHistorySentinel([{ isIntersecting: true }], {
      container, paging, window: owner, visibleCount, hasEarlierMessages, historyCursor: cursor,
      sessionId: () => "a",
      setVisibleCount: (update) => { visibleCount = update(visibleCount); },
      loadOlderPage: (sid, before) => loadOlderPage(owner, sid, before),
    });
  };
  return {
    loads, container, paging, observe,
    reachTop: observe("older"),
    replace: () => { window++; return observe("older"); },
    scrollTo: (top) => { container.scrollTop = top; paging.track(container); },
    layout: (height, messages = [], count = visibleCount) => {
      container.scrollHeight = height;
      paging.restore(container, count, messages);
    },
  };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));
const cursors = (chat) => chat.loads.map(({ before }) => before);

function prepend(load) {
  const first = {};
  load.onPrepend(first);
  load.resolve({ oldestEntryId: "oldest" });
  return first;
}

test("with every message loaded, reaching the top widens the render window and keeps its position", () => {
  const chat = mount({ hasEarlierMessages: false });
  chat.reachTop();
  chat.layout(4100, [], 50);
  assert.equal(chat.container.scrollTop, 0);
  chat.layout(4500);
  assert.equal(chat.container.scrollTop, 500);
  assert.deepEqual(chat.loads, []);
});

test("keeps the reader's own scrolling during an older page request and restores only its rendered prepend", async () => {
  const chat = mount();
  chat.reachTop();
  assert.equal(chat.loads[0].sid, "a");
  assert.deepEqual(cursors(chat), ["older"]);
  chat.scrollTo(70);
  chat.layout(4100, [{}], 100); // unrelated render while the request is pending
  assert.equal(chat.container.scrollTop, 70);
  chat.scrollTo(120);
  const first = prepend(chat.loads[0]);
  chat.layout(5200, [{}], 100); // another render, not the accepted prepend
  assert.equal(chat.container.scrollTop, 120);
  chat.layout(5300, [first, {}], 1); // the loaded page is still sliced off
  assert.equal(chat.container.scrollTop, 120);
  chat.layout(5500, [first, {}], 100);
  assert.equal(chat.container.scrollTop, 1520);
  chat.layout(5600, [first, {}], 100);
  assert.equal(chat.container.scrollTop, 1520); // consumed once
  await settled();
});

test("a report before the next cursor renders does not fetch the landed page again", async () => {
  const chat = mount();
  chat.reachTop();
  prepend(chat.loads[0]);
  await settled();
  chat.reachTop();
  assert.deepEqual(cursors(chat), ["older"]);
  chat.observe("oldest")();
  assert.deepEqual(cursors(chat), ["older", "oldest"]);
});

test("a failed page can be retried; neither failure nor an accepted empty page leaves an anchor", async () => {
  const chat = mount();
  chat.reachTop();
  chat.loads[0].resolve(undefined);
  await settled();
  chat.layout(4500, [{}], 100);
  assert.equal(chat.container.scrollTop, 0);
  chat.reachTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
  chat.loads[1].resolve({ oldestEntryId: "oldest" });
  await settled();
  chat.layout(4600, [{}], 100);
  assert.equal(chat.container.scrollTop, 0);
  chat.reachTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
});

test("branch invalidation discards the pending anchor without blocking or unlocking a new request at the same cursor", async () => {
  const chat = mount();
  chat.reachTop();
  chat.scrollTo(150);
  const reachNewTop = chat.replace();
  chat.container.scrollTop = 20;
  chat.layout(5000, [{}], 100); // new branch renders before the old response
  assert.equal(chat.container.scrollTop, 20);
  chat.reachTop(); // queued report from the old observer
  reachNewTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
  chat.loads[0].resolve(undefined); // the hook discards the stale response
  await settled();
  reachNewTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
  assert.equal(chat.paging.isLoading(1), true);
  const first = prepend(chat.loads[1]);
  chat.layout(5200, [first, {}], 100);
  assert.equal(chat.container.scrollTop, 220);
  await settled();
  reachNewTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
});

test("even an accepted page cannot restore after its history window is replaced before layout", async () => {
  const chat = mount();
  chat.reachTop();
  const first = prepend(chat.loads[0]);
  const reachNewTop = chat.replace();
  chat.layout(4700, [first, {}], 100);
  assert.equal(chat.container.scrollTop, 0);
  await settled();
  reachNewTop();
  assert.deepEqual(cursors(chat), ["older", "older"]);
});
