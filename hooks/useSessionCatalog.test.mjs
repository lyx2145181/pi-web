import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const React = await jiti.import("react");
const { createRoot } = await jiti.import("react-dom/client");
const { useSessionCatalog, useInitialCatalogSelection } = await jiti.import("./useSessionCatalog.ts");
const { showsProjectPlaceholder } = await jiti.import("@/lib/model-onboarding");

const noop = () => {};
const target = { id: "linked", cwd: "/work/linked", modified: "2026-12-01T00:00:00Z" };
const other = { id: "other", cwd: "/work/other", modified: "2026-12-02T00:00:00Z" };
const ok = (sessions) => Response.json({ sessions, sessionListVersion: 1 });
const failed = () => new Response(null, { status: 503 });

async function runCatalog(t, { summary, next, initialSessionId = target.id, initialSession = null }) {
  const document = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null, visibilityState: "hidden" });
  const window = { document, HTMLIFrameElement: class {} };
  document.defaultView = window;
  const container = {
    nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, addEventListener: noop, removeEventListener: noop,
  };
  document.documentElement = container;
  const original = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const requested = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requested.push(url);
    if (url === "/api/sessions?summary=1") return summary;
    if (url === "/api/agent/running") return Response.json({ sessionListVersion: 1 });
    assert.match(url, /^\/api\/sessions(?:\?.*)?$/);
    assert.ok(next.length, "unexpected additional catalog request");
    return next.shift();
  });
  const opened = [];
  let missing = 0;
  let view;
  const onSelectSession = (session, initial) => opened.push([session.id, initial]);
  const onMissing = () => { missing++; };
  function Sidebar() {
    const [selectedCwd, setSelectedCwd] = React.useState(null);
    const catalog = useSessionCatalog({ noteUiRevision: noop, initialSessionId });
    const restored = useInitialCatalogSelection({
      ...catalog, selectedCwd, initialSessionId, initialSession, setSelectedCwd, onSelectSession, onMissing,
    });
    view = { ...catalog, selectedCwd, restored };
    return null;
  }
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    Object.assign(globalThis, original);
  });
  await React.act(async () => root.render(React.createElement(Sidebar)));
  return {
    requested, opened,
    get view() { return view; },
    get missing() { return missing; },
    get onboarding() {
      return showsProjectPlaceholder({
        initialSessionRestored: !initialSessionId || view.restored.current,
        showChat: view.selectedCwd !== null,
        catalogLoaded: view.listedCatalog !== null,
        activeCwd: view.selectedCwd,
        requestedCwd: null,
        hasRecentProjects: Boolean(view.listedCatalog?.sessions.length),
      });
    },
    poll: () => React.act(async () => {
      document.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    }),
    hydrate: () => React.act(async () => { t.mock.timers.tick(750); }),
    addLocalRow: () => React.act(async () => view.setAllSessions([other])),
  };
}

test("a failed first summary preserves the deep link until the running poll recovers", async (t) => {
  const app = await runCatalog(t, { summary: failed(), next: [ok([other, target])] });
  assert.equal(app.view.loading, false);
  assert.match(app.view.error, /503/);
  assert.equal(app.missing, 0);
  assert.equal(app.onboarding, false);
  await app.addLocalRow();
  assert.equal(app.view.selectedCwd, null);
  assert.deepEqual(app.opened, []);
  await app.poll();
  assert.deepEqual(app.requested, ["/api/sessions?summary=1", "/api/agent/running", "/api/sessions"]);
  assert.equal(app.view.selectedCwd, target.cwd);
  assert.deepEqual(app.opened, [[target.id, true]]);
  assert.equal(app.missing, 0);
  assert.equal(app.view.error, null);
});

test("a summary miss waits for a full list; a failed full read retries at the same version", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = await runCatalog(t, {
    summary: Response.json({ sessions: [other], listToken: "summary", sessionListVersion: 1 }),
    next: [failed(), Response.json({ sessions: [], removedSessionIds: [other.id], listToken: "full", sessionListVersion: 1 })],
  });
  assert.equal(app.missing, 0);
  assert.equal(app.view.selectedCwd, null);
  assert.equal(app.onboarding, false);
  await app.hydrate();
  assert.equal(app.missing, 0);
  assert.match(app.view.error, /503/);
  await app.poll();
  assert.deepEqual(app.requested, ["/api/sessions?summary=1", "/api/sessions?force=1&since=summary", "/api/agent/running", "/api/sessions?since=summary"]);
  assert.deepEqual(app.view.listedCatalog, { sessions: [], summary: false });
  assert.equal(app.missing, 1);
  assert.equal(app.onboarding, true);
  assert.deepEqual(app.opened, []);
  await app.poll();
  assert.equal(app.missing, 1);
  assert.equal(app.requested.filter((url) => url.startsWith("/api/sessions")).length, 3);
});

test("confirmed missing can fall back to the recent project, never before the full list", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = await runCatalog(t, { summary: ok([other]), next: [ok([other])] });
  assert.equal(app.view.selectedCwd, null);
  assert.equal(app.missing, 0);
  await app.hydrate();
  assert.equal(app.missing, 1);
  assert.equal(app.view.selectedCwd, other.cwd);
  assert.deepEqual(app.opened, []);
});

test("a summary hit opens immediately and detail hydration does not reopen it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = await runCatalog(t, { summary: ok([{ ...target, detailsPending: true }]), next: [ok([target])] });
  assert.deepEqual(app.opened, [[target.id, true]]);
  assert.equal(app.view.sessionDetailsLoaded, false);
  await app.hydrate();
  assert.equal(app.view.sessionDetailsLoaded, true);
  assert.deepEqual(app.opened, [[target.id, true]]);
  assert.equal(app.missing, 0);
});

test("a direct view hit opens the chat without waiting for the catalogue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishSummary;
  const app = await runCatalog(t, {
    summary: new Promise((resolve) => { finishSummary = resolve; }),
    initialSession: target,
    next: [ok([other, target])],
  });
  assert.equal(app.view.loading, true);
  assert.equal(app.view.listedCatalog, null);
  assert.equal(app.view.selectedCwd, target.cwd);
  assert.deepEqual(app.opened, [[target.id, true]]);
  await React.act(async () => { finishSummary(ok([other])); });
  await app.hydrate();
  assert.deepEqual(app.opened, [[target.id, true]]);
  assert.equal(app.missing, 0);
});

test("a linked row added by a delta restores against the full reconstructed list", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = await runCatalog(t, {
    summary: Response.json({ sessions: [other], listToken: "summary", sessionListVersion: 1 }),
    next: [Response.json({ sessions: [target], removedSessionIds: [], afterSessionIds: [other.id], listToken: "full", sessionListVersion: 1 })],
  });
  assert.deepEqual(app.opened, []);
  await app.hydrate();
  assert.deepEqual(app.view.listedCatalog, { sessions: [other, target], summary: false });
  assert.deepEqual(app.opened, [[target.id, true]]);
  assert.equal(app.missing, 0);
});

test("without a deep link an optimistic row cannot open an unrelated project", async (t) => {
  const app = await runCatalog(t, { summary: failed(), next: [ok([])], initialSessionId: null });
  await app.addLocalRow();
  assert.equal(app.view.selectedCwd, null);
  assert.equal(app.onboarding, false);
  await app.poll();
  assert.equal(app.view.selectedCwd, null);
  assert.equal(app.onboarding, true);
});
