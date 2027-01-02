import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { BranchPanel } = await jiti.import("./BranchPanel.tsx");
const { branchPanelCopy } = await jiti.import("./branch-panel-copy.ts");
const root = { id: "root", name: "Original", parentId: null, forkId: null, tipId: "a", turns: ["a"], star: false, hidden: false };
const branch = { ...root, id: "route", name: "Offline", parentId: "root", forkId: "a", tipId: "b", turns: ["b"], star: true };
const mark = { entryId: "a", routeId: "root", name: "Initial scope" };
const book = { routes: [root, branch], current: branch.id, previous: root.id, trunk: root.id, marks: [mark] };
function render(locked = false, changing = false, data = book, pinned = false) {
  const unsupported = () => { throw new Error("Rendering must not issue commands"); };
  return renderToStaticMarkup(h(I18nProvider, null, h(BranchPanel, { controls: { book: data, locked, changing, act: unsupported, locate: unsupported, suggest: unsupported }, pinned, onTogglePin: unsupported, onClose: unsupported })));
}

test("panel renders save points, current and previous branches, switches and real SVG link paths", () => {
  const html = render();
  assert.match(html, /aria-pressed="true" aria-label="Hide save points"/);
  assert.match(html, /aria-label="Search branches or save points"/);
  assert.match(html, /bp-wire-active" d="M\d+/);
  assert.match(html, /aria-current="true"><span class="bp-cut">Offline/);
  assert.match(html, /Previous branch<span class="bp-cut">Original/);
  assert.match(html, /Initial scope/);
  assert.match(html, /aria-label="Remove star: Offline"/);
});

test("pin is a toggle beside Close with a stable accessible name", () => {
  assert.match(render(), /class="bp-panel-pin" aria-pressed="false" aria-label="Pin branch panel" title="Pin branch panel"/);
  assert.match(render(true, false, book, true), /class="bp-panel-pin" aria-pressed="true" aria-label="Pin branch panel" title="Unpin branch panel"[^>]*>.*?<\/button><button[^>]*aria-label="Close"/);
  assert.equal(branchPanelCopy("zh-CN").pinPanel, "固定分支面板");
  assert.equal(branchPanelCopy("zh-CN").unpinPanel, "取消固定分支面板");
});

test("running sessions still render search but disable navigation and management", () => {
  const html = render(true);
  assert.match(html, /class="bp-foot bp-foot-locked">.*class="bp-lock-status bp-cut" role="status"/);
  assert.match(html, /read-only while the session is running/);
  assert.doesNotMatch(html, /class="bp-notice"/);
  assert.match(html, /class="bp-name" disabled="" title="Offline"/);
  assert.match(html, /aria-label="Manage: Offline"[^>]*disabled/);
  assert.match(html, /type="search" aria-label="Search branches or save points"/);
});

test("transient write lock disables actions without showing the running-session notice", () => {
  const html = render(true, true);
  assert.match(html, /class="bp-name" disabled="" title="Offline"/);
  assert.match(html, /class="bp-foot">/);
  assert.doesNotMatch(html, /bp-lock-status|read-only while the session is running/);
});

test("native Pi labels render as independent badges, not save points", () => {
  assert.doesNotMatch(render(), /data-entry-label/);
  const html = render(false, false, { ...book, labels: { a: "Native review" } });
  assert.match(html, /class="bp-entry-labels" data-entry-label="".*Native review/);
  assert.match(html, /Hide save points" title="Hide save points".*>1<\/button>/);
  assert.doesNotMatch(html, /Manage: Native review/);
});

test("panel copy stays separate and follows the current UI language", () => {
  assert.equal(branchPanelCopy("zh-CN").searchMarks, "搜索分支或保存点");
  assert.equal(branchPanelCopy("en").rounds(1), "1 turn");
});
