import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

function chatMountBlock() {
  const start = source.indexOf("{activeAgentTab && ");
  assert.notEqual(start, -1, "the SessionChatPanel mount block was not found");
  const renderStart = source.indexOf("<SessionChatPanel", start);
  assert.notEqual(renderStart, -1, "SessionChatPanel was not rendered in the mount block");
  const end = source.indexOf("\n          )}", renderStart);
  assert.notEqual(end, -1, "the SessionChatPanel mount block end was not found");
  return source.slice(start, end);
}

// Runs the actual inline callback AppShell hands the viewer, so a wrong source
// session or a dropped file target cannot pass by matching text.
function runChatOpenFile(sessionId, filePath, target) {
  const block = chatMountBlock();
  const propStart = block.indexOf("onOpenFile={");
  assert.notEqual(propStart, -1, "onOpenFile was not bound on SessionChatPanel");
  const exprStart = propStart + "onOpenFile={".length;
  const exprEnd = block.indexOf("\n              )}", exprStart);
  assert.notEqual(exprEnd, -1, "the onOpenFile expression end was not found");
  const expression = block.slice(exprStart, exprEnd + "\n              )".length);
  const calls = [];
  const context = vm.createContext({
    activeAgentTab: { sessionId },
    getFileName: (path) => path.slice(path.lastIndexOf("/") + 1),
    handleOpenFile: (...args) => { calls.push(args); },
  });
  const callback = vm.runInContext(stripTypeScriptTypes(expression), context);
  callback(filePath, target);
  assert.equal(calls.length, 1, "handleOpenFile is called exactly once");
  return calls[0];
}

test("the active child tab renders a full session chat, not the retired read-only viewer", () => {
  assert.match(chatMountBlock(), /^\{activeAgentTab && \(/);
  assert.match(chatMountBlock(), /<SessionChatPanel/);
  assert.ok(!source.includes("<SubagentViewer"));
});

test("child chat file links retain their authorization context and PDF or source target", () => {
  for (const [path, expectedName, target] of [
    ["/repo/docs/spec.pdf", "spec.pdf", { page: 7 }],
    ["/repo/src/a.ts", "a.ts", { lines: { start: 10, end: 12 } }],
    ["/repo/src/b.ts", "b.ts", undefined],
  ]) {
    const [file, name, options] = runChatOpenFile("child-session", path, target);
    assert.equal(file, path);
    assert.equal(name, expectedName);
    assert.equal(options.sourceSessionId, "child-session");
    assert.equal(options.target, target);
  }
});
