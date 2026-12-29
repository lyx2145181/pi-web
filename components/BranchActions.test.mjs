import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { BranchActionsProvider, BranchAnswerActions, BranchTranscriptPaths } = await jiti.import("./BranchActions.tsx");

function route(id, name, parentId, forkId, turns, hidden = false) {
  return { id, name, parentId, forkId, turns, hidden, tipId: turns.at(-1) ?? id, star: false };
}
const routes = [
  route("root", "Main discussion", null, null, ["answer"]),
  route("branch", "Inventory", "root", "answer", []),
  route("nested", "Stock counts", "branch", null, []),
  route("hidden", "Hidden route", "root", "answer", [], true),
];
function controls(current = "root", locked = false) {
  return {
    book: { routes, current, previous: null, trunk: "root", marks: [{ entryId: "answer", routeId: "root", name: "Saved label" }] },
    locked, act: async () => true, locate() {}, suggest: async () => "",
  };
}
function render(children, state = controls()) {
  return renderToStaticMarkup(h(I18nProvider, null, h(BranchActionsProvider, { controls: state, target: null, onClear() {} }, children)));
}

test("idle composer places branch creation immediately before Send and respects the lock", () => {
  const composer = h(ChatInput, { onSend() {}, onAbort() {} });
  const html = render(composer, controls("root", true));
  assert.match(html, /class="branch-action branch-composer-button"[^>]*disabled=""[^>]*>[\s\S]*?<\/button><button[^>]*aria-label="Send"/);
  assert.doesNotMatch(render(composer, null), /branch-composer-button/);
});

test("only recorded answer anchors expose saved-point actions", () => {
  const actions = (entryId) => h(BranchAnswerActions, { entryId, answer: "A reply" });
  assert.match(render(actions("answer")), /Saved label[\s\S]*Rename[\s\S]*Remove saved point[\s\S]*Branch from here/);
  assert.equal(render(actions("tool-call")), "");
});

test("saved point menu exposes generation as a non-submit action and disables it when locked", () => {
  const actions = h(BranchAnswerActions, { entryId: "answer", answer: "A reply" });
  const enabled = render(actions);
  assert.match(enabled, /<button type="button" class="branch-action">Generate saved point name<\/button>/);
  assert.doesNotMatch(enabled, /type="submit"/);
  assert.match(render(actions, controls("root", true)), /<button[^>]*disabled=""[^>]*>Generate saved point name<\/button>/);
});

test("visible children have re-entry links; hidden routes do not", () => {
  const paths = h(BranchTranscriptPaths, { entryId: "answer" });
  const html = render(paths);
  assert.match(html, /branch-transcript-paths[\s\S]*<button[^>]*>[\s\S]*Inventory/);
  assert.doesNotMatch(html, /Stock counts|Hidden route/);
});

test("consecutive empty routes sharing an anchor retain both dividers in path order", () => {
  const html = render(h(BranchTranscriptPaths, { entryId: "answer" }), controls("nested"));
  assert.match(html, /data-current="false"[\s\S]*Inventory[\s\S]*data-current="true"[\s\S]*Stock counts/);
  assert.doesNotMatch(html, /branch-transcript-paths/);
});
