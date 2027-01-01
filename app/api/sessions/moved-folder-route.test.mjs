import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { POST } = await jiti.import("./[id]/moved-folder/route.ts");
const { reserveDirectoryMutation } = await jiti.import("../../../lib/directory-mutation.ts");
const { invalidateSessionListCache, invalidateSessionPathCache } = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

/** A saved session whose project folder was renamed from `old` to `new`. */
async function movedProject(t) {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "pi-web-moved-route-")));
  const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, registry: globalThis.__piSessions };
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const oldCwd = join(dir, "old");
  const newCwd = join(dir, "new");
  mkdirSync(oldCwd);
  const manager = SessionManager.create(oldCwd, join(dir, "agent", "sessions", "old"));
  manager.appendMessage({ role: "user", content: "Before the move", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  renameSync(oldCwd, newCwd);
  invalidateSessionListCache();
  const id = manager.getSessionId();
  t.after(async () => {
    globalThis.__piSessions = previous.registry;
    if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, id, oldCwd, newCwd, path: manager.getSessionFile() };
}

function post(id, body, headers = {}) {
  return POST(
    new Request(`http://localhost/api/sessions/${id}/moved-folder`, {
      method: "POST",
      headers: { host: "localhost", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function wrapper(cwd, running) {
  const calls = { shutdown: 0, oldPathThere: null };
  return { calls, cwd, isAlive: () => true, isRunning: () => running, shutdown: async () => { calls.shutdown += 1; calls.oldPathThere = existsSync(cwd); } };
}

test("links the old path, keeps the session file as it is, and closes only the old folder's wrappers", async (t) => {
  const { id, oldCwd, newCwd, path } = await movedProject(t);
  const before = readFileSync(path, "utf8");
  const stale = wrapper(oldCwd, false);
  const inNewFolder = wrapper(newCwd, true);
  globalThis.__piSessions = new Map([[id, stale], ["other", inNewFolder]]);

  const response = await post(id, { cwd: newCwd });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { path: oldCwd, target: newCwd });
  assert.equal(realpathSync(oldCwd), newCwd);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(stale.calls, { shutdown: 1, oldPathThere: false });
  assert.equal(inNewFolder.calls.shutdown, 0, "a run in the new folder goes on");
  assert.ok([...globalThis.__piAdditionalAllowedRoots].some((root) => root === newCwd.replaceAll("\\", "/")));

  const again = await post(id, { cwd: newCwd });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, "cwd-exists");
});

test("a second move refuses running or starting sessions whose old paths depend on the missing link", async (t) => {
  const { id, b, middle, alias, c, oldCwd } = await twiceMovedProject(t);
  const idle = wrapper(oldCwd, false);
  for (const busyPath of [b, middle, alias]) {
    const running = wrapper(busyPath, true);
    globalThis.__piSessions = new Map([[id, idle], ["running", running]]);
    const response = await post(id, { cwd: c });
    assert.equal(response.status, 409, busyPath);
    assert.equal((await response.json()).code, "session-busy");
    assert.equal(existsSync(b), false);
    assert.equal(running.calls.shutdown, 0);
    assert.equal(idle.calls.shutdown, 0);
  }
  globalThis.__piSessions = new Map([[id, idle]]);
  const previous = globalThis.__piStartingSessionCwds;
  globalThis.__piStartingSessionCwds = new Map([[alias, 1]]);
  t.after(() => { globalThis.__piStartingSessionCwds = previous; });
  const response = await post(id, { cwd: c });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "session-busy");
  assert.equal(existsSync(b), false);
  assert.equal(idle.calls.shutdown, 0);
});

test("a second move closes all affected idle sessions once, not sessions already at the new folder", async (t) => {
  const { id, b, middle, alias, c, oldCwd, dir } = await twiceMovedProject(t);
  const cAlias = join(dir, "c-alias");
  symlinkSync(c, cAlias, "junction");
  const affected = [oldCwd, middle, b, alias].map((cwd) => wrapper(cwd, false));
  const unaffected = [wrapper(c, true), wrapper(cAlias, false)];
  globalThis.__piSessions = new Map([...affected, ...unaffected].map((session, i) => [String(i), session]));
  const response = await post(id, { cwd: c });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { path: b, target: c });
  assert.equal(realpathSync(oldCwd), c);
  assert.equal(realpathSync(alias), join(c, "sub"));
  assert.equal(join(readlinkSync(oldCwd)), middle);
  assert.equal(join(readlinkSync(middle)), b);
  assert.deepEqual(affected.map(({ calls }) => calls), affected.map(() => ({ shutdown: 1, oldPathThere: false })));
  assert.ok(unaffected.every(({ calls }) => calls.shutdown === 0));
});

async function twiceMovedProject(t) {
  const project = await movedProject(t);
  const { oldCwd, newCwd: b, dir } = project;
  const c = join(dir, "c");
  const middle = join(dir, "middle");
  const alias = join(dir, "alias");
  mkdirSync(join(b, "sub"));
  symlinkSync(b, middle, "junction");
  symlinkSync(middle, oldCwd, "junction");
  symlinkSync(join(oldCwd, "sub"), alias, "junction");
  renameSync(b, c);
  return { ...project, b, middle, alias, c };
}

test("refusals create no link", async (t) => {
  const { dir, id, oldCwd, newCwd } = await movedProject(t);
  const refused = async (response, status, code) => {
    const result = await response;
    assert.equal(result.status, status);
    assert.equal((await result.json()).code, code);
    assert.equal(existsSync(oldCwd), false);
  };
  await refused(post(id, { cwd: "relative" }), 400, "cwd-invalid");
  await refused(post(id, {}), 400, "cwd-invalid");
  await refused(post(id, { cwd: join(dir, "nowhere") }), 400, "cwd-invalid");
  await refused(post("unknown-session", { cwd: newCwd }), 404, "not_found");
  await refused(post(id, { cwd: newCwd }, { "Content-Type": "text/plain" }), 415, "request-denied");
  await refused(post(id, { cwd: newCwd }, { origin: "https://evil.example" }), 403, "request-denied");
  globalThis.__piSessions = new Map([[id, wrapper(oldCwd, true)]]);
  await refused(post(id, { cwd: newCwd }), 409, "session-busy");
  const stale = wrapper(oldCwd, false);
  globalThis.__piSessions = new Map([[id, stale]]);
  const release = reserveDirectoryMutation([newCwd]);
  try {
    await refused(post(id, { cwd: newCwd }), 409, "directory_busy");
    assert.equal(stale.calls.shutdown, 0);
  } finally {
    release();
  }
});
