import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/file-upload-react-shim.mjs";

const fixturePath = (url) => fileURLToPath(new URL(url, import.meta.url)).replaceAll("\\", "/").replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const shim = fixturePath("./__fixtures__/file-upload-react-shim.mjs");
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
  alias: {
    "react/jsx-runtime": createRequire(import.meta.url).resolve("react/jsx-runtime"),
    react: shim,
    [fixturePath("../hooks/useI18n")]: shim,
  },
});
const { FileExplorer } = await jiti.import("./FileExplorer.tsx");
const { SessionSidebar } = await jiti.import("./SessionSidebar.tsx");
const { SidebarToast } = await jiti.import("./SidebarToast.tsx");

const A = "/project/main";
const B = "/project/worktree";
const noop = () => {};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const conflicts = { conflicts: ["notes.txt"] };

function find(element, predicate) {
  if (Array.isArray(element)) {
    for (const child of element) {
      const match = find(child, predicate);
      if (match) return match;
    }
  } else if (element?.props) {
    if (predicate(element)) return element;
    return find(element.props.children, predicate);
  }
}

// No server or writes: defer preflight replies and record the mocked XHR sends.
function mockUpload(t) {
  const checks = [];
  const uploads = [];
  const cleanup = [];
  const globals = {
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }),
    document: Object.assign(new EventTarget(), { visibilityState: "hidden" }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
    fetch: async (url) => {
      if (url.endsWith("?type=upload-check")) {
        const reply = Promise.withResolvers();
        checks.push({ url, reply: reply.resolve, fail: reply.reject });
        return reply.promise;
      }
      return Response.json(url.startsWith("/api/sessions") ? { sessions: [] } : {});
    },
    XMLHttpRequest: class {
      upload = {};
      open(_method, url) { this.url = url; }
      send() {
        uploads.push({ url: this.url, reply: (status, data) => {
          this.status = status;
          this.responseText = JSON.stringify(data);
          this.onload();
        } });
      }
    },
  };
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  }
  t.after(() => {
    try {
      for (const unmount of cleanup.reverse()) unmount();
    } finally {
      for (const [name, prior] of Object.entries(previous)) {
        if (prior) Object.defineProperty(globalThis, name, prior);
        else delete globalThis[name];
      }
    }
  });
  return { checks, uploads, cleanup };
}

function start(view) {
  const input = find(view.result, (node) => node.type === "input" && node.props.type === "file" && node.props.multiple);
  assert.ok(input);
  input.props.onChange({ target: { files: [new File(["fixture"], "notes.txt")], value: "fixture" } });
  view.flush();
}

function explorer(cleanup, onToast) {
  const props = { cwd: A, onOpenFile: noop, onToast, changesCollapsed: true };
  const view = renderHook(FileExplorer, props);
  cleanup.push(view.unmount);
  return { view, visit: (cwd) => view.rerender({ ...props, cwd }) };
}

function action(toast, id) {
  return toast.actions.find((a) => a.id === id).onClick;
}

test("a stale conflict action stays inert when returning to the same cwd", async (t) => {
  const { checks, uploads, cleanup } = mockUpload(t);
  const notices = [];
  const { view, visit } = explorer(cleanup, (toast) => notices.push(toast));
  start(view);
  await settle();
  checks[0].reply(Response.json(conflicts));
  await settle();
  const question = notices[0];
  assert.equal(question.question, true);
  visit(B);
  action(question, "replace")();
  assert.equal(uploads.length, 0, "old Replace must not dispatch on another cwd");
  visit(A);
  action(question, "skip")();
  assert.equal(uploads.length, 0, "old Skip must not dispatch on a new visit to the same cwd");
});

test("late checks cannot show a question, dispatch a write, or clear a newer check", async (t) => {
  const { checks, uploads, cleanup } = mockUpload(t);
  const notices = [];
  const { view, visit } = explorer(cleanup, (toast) => notices.push(toast));
  start(view);
  await settle();
  const oldBody = Promise.withResolvers();
  checks[0].reply({ ok: true, json: () => oldBody.promise });
  await settle();
  visit(B);
  visit(A);
  start(view);
  await settle();
  assert.equal(checks.length, 2, "the new visit can start its own check");
  oldBody.resolve(conflicts);
  await settle();
  assert.deepEqual(notices, []);
  view.flush();
  start(view);
  await settle();
  assert.equal(checks.length, 2, "the new check is still busy");
  visit(B);
  checks[1].reply(Response.json({}));
  await settle();
  assert.deepEqual(uploads, [], "a stale conflict-free check must not start an upload");
  start(view);
  await settle();
  visit(A);
  checks[2].fail(new Error("superseded check"));
  await settle();
  assert.deepEqual(notices, [], "a stale failure must not appear in the new cwd");
});

for (const [id, strategy] of [["replace", "overwrite"], ["skip", "skip"]]) {
  test(`same-cwd ${id} dispatches ${strategy}; an already sent upload is not cancelled`, async (t) => {
    const { checks, uploads, cleanup } = mockUpload(t);
    const notices = [];
    const { view, visit } = explorer(cleanup, (toast) => notices.push(toast));
    start(view);
    await settle();
    checks[0].reply(Response.json(conflicts));
    await settle();
    visit(A);
    action(notices[0], id)();
    assert.deepEqual(uploads.map((upload) => upload.url), [`/api/files/project/main?type=upload&conflict=${strategy}`]);
    visit(B);
    visit(A);
    uploads[0].reply(409, conflicts);
    await settle();
    assert.equal(notices.length, 1, "the old dispatched request's late 409 must not ask again");
  });
}

test("the sidebar drops the old visible and queued upload messages, preserving unrelated notices", async (t) => {
  const { checks, cleanup } = mockUpload(t);
  const props = { selectedCwd: A, selectedSessionId: null, onSelectSession: noop };
  const sidebar = renderHook(SessionSidebar, props);
  cleanup.push(sidebar.unmount);
  const explorerProps = () => find(sidebar.result, (node) => node.type === FileExplorer).props;
  const fileToast = () => find(sidebar.result, (node) => node.type === SidebarToast && node.props.regionClassName === "sidebar-files-toast-region").props;
  const view = renderHook(FileExplorer, explorerProps());
  cleanup.push(view.unmount);
  const checkConflict = async () => {
    start(view);
    await settle();
    checks.at(-1).reply(Response.json(conflicts));
    await settle();
    view.flush();
    sidebar.flush();
  };
  const unrelated = explorerProps().onToast;
  await checkConflict();
  const oldToast = fileToast().toast;
  assert.equal(typeof action(oldToast, "replace"), "function");
  const undo = { id: "undo", label: "Undo", onClick: noop };
  unrelated({ message: "Moved", actions: [undo] });
  await checkConflict(); // second question queued behind the first and the move
  unrelated({ message: "Folder created" });
  // Drive the same lifecycle as the explorer's child commit, then the parent's layout effect.
  view.rerender({ ...explorerProps(), cwd: B });
  sidebar.rerender({ ...props, selectedCwd: B });
  assert.equal(explorerProps().cwd, B);
  assert.equal(fileToast().toast.message, "Moved");
  assert.deepEqual(fileToast().toast.actions, [undo]);
  const moveId = fileToast().toast.id;
  view.rerender({ ...explorerProps(), cwd: A });
  sidebar.rerender(props);
  assert.equal(fileToast().toast.id, moveId, "an unrelated visible toast stays in place");
  fileToast().onDismiss();
  sidebar.flush();
  assert.equal(fileToast().toast.message, "Folder created", "the queued old question must not reappear on return");
});
