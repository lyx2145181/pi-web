import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getRpcSession, getRpcSessionInfos, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { createSideSession } = await jiti.import("./session-fork.ts");
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");

async function waitFor(read) {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    const result = read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for the fixture RPC event or session entry");
}

async function fixture(t, { asksOnStartup = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-handoff-deferral-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const sessionDir = join(root, "sessions");
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const opened = [];
  t.after(async () => {
    try {
      // Also drain an unexpected replacement if the old deadlock regresses.
      const unexpected = getRpcSessionInfos({ includeTransient: true }).filter((info) => info.cwd === cwd)
        .map((info) => getRpcSession(info.id)).filter(Boolean);
      await Promise.all([...new Set([...opened, ...unexpected])].map((session) => session.shutdown()));
    } finally {
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      await rm(root, { recursive: true, force: true });
    }
  });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(cwd);
  await writeFile(join(agentDir, "extensions", "handoff.js"), `export default function (pi) {
    if (${asksOnStartup}) pi.on("session_start", async (_event, ctx) => {
      if (ctx.sessionManager.getHeader().parentSession) await ctx.ui.confirm("Start fixture session?", "Fixture only");
    });
    pi.registerCommand("handoff-test", { description: "Fixture handoff", handler: async (_args, ctx) => {
      const optionsCalled = [];
      const result = await ctx.newSession({
        parentSession: ctx.sessionManager.getSessionFile(),
        setup: async () => { optionsCalled.push("setup"); },
        withSession: async () => { optionsCalled.push("withSession"); },
      });
      ctx.sessionManager.appendCustomEntry("handoff-result", { result, optionsCalled });
    } });
  }
`);
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: "user", content: "Earlier context", timestamp: Date.now() });
  const file = manager.getSessionFile();
  appendSessionToolSelection(manager, ["read", "grep"]);
  async function open(id, path) {
    const { session } = await startRpcSession(id, path);
    opened.push(session);
    return session;
  }
  return { cwd, sessionDir, file, id: manager.getSessionId(), open };
}

async function assertCancelledWithoutReplacement(fixture, session) {
  const events = [];
  const unsubscribe = session.onEvent((event) => events.push(event));
  try {
    const before = (await readdir(fixture.sessionDir)).sort();
    await session.send({ type: "prompt", message: "/handoff-test" });
    const entry = await waitFor(() => session.inner.sessionManager.getEntries()
      .find((entry) => entry.customType === "handoff-result"));
    assert.deepEqual(entry.data, { result: { cancelled: true }, optionsCalled: [] });
    assert.deepEqual((await readdir(fixture.sessionDir)).sort(), before);
    assert.ok(!events.some((event) => event.type === "session_replaced" || event.type === "prompt_error"));
    assert.ok(session.isAlive());
  } finally {
    unsubscribe();
  }
}

test("extension handoff is deferred without creating a detached target; ordinary startup dialogs still work", async (t) => {
  const f = await fixture(t, { asksOnStartup: true });
  const source = await f.open(f.id, f.file);
  await assertCancelledWithoutReplacement(f, source);
  assert.ok(!source.inner.getActiveToolNames().some((name) => ["bash", "powershell", "edit", "write"].includes(name)));

  // Exercise the same startup handler that would have blocked a replacement, but through
  // an ordinary open: the registered wrapper can replay its dialog before binding completes.
  const manager = SessionManager.create(f.cwd, f.sessionDir, { parentSession: f.file });
  manager.appendMessage({ role: "user", content: "Standalone open", timestamp: Date.now() });
  const target = await f.open(manager.getSessionId(), manager.getSessionFile());
  const events = [];
  const unsubscribe = target.onEvent((event) => events.push(event));
  try {
    const dialog = await waitFor(() => events.find((event) => event.type === "extension_ui_request" && event.method === "confirm"));
    assert.equal(dialog.title, "Start fixture session?");
    await target.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
    await target.waitUntilReady();
  } finally {
    unsubscribe();
  }
});

test("a side chat still refuses extension handoff even when it loads the command", async (t) => {
  const f = await fixture(t);
  const side = createSideSession(f.file);
  await assertCancelledWithoutReplacement(f, await f.open(side.sessionId, side.path));
});
