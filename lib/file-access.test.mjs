import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Loaded through jiti so the module's own extensionless imports resolve the way
// the app resolves them (tsconfig moduleResolution: "bundler"); bare
// `import("./path-security.ts")` only works while that file has no imports.
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./path-security.ts");
}

test("session grouping cannot grant a file root once Git no longer verifies the checkout", async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-roots-")));
  const agentDir = path.join(base, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSuffix = process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "_wt";
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSuffix === undefined) delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
    else process.env.PI_WEB_WORKTREE_BASE_SUFFIX = previousSuffix;
    delete globalThis.__piAllowedRootsCache;
    delete globalThis.__piAdditionalAllowedRoots;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const jiti = (await import("jiti")).createJiti(import.meta.url);
  const { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } =
    await jiti.import("./file-access.ts");
  const { listAllSessions } = await jiti.import("./session-reader.ts");
  const repo = path.join(base, "repo");
  const checkout = path.join(`${repo}_wt`, "feature");
  const git = (...args) => execFileSync("git", [
    "-C", repo, "-c", "user.name=Pi Web Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args,
  ], { stdio: "pipe" });
  fs.mkdirSync(repo);
  git("init", "--quiet", "-b", "main");
  git("commit", "--quiet", "--allow-empty", "-m", "base");
  git("worktree", "add", "--quiet", "-b", "feature", checkout);
  const repoFile = path.join(repo, "notes.txt");
  fs.writeFileSync(repoFile, "project notes");

  const sessionDir = path.join(agentDir, "sessions", "fixture");
  fs.mkdirSync(sessionDir, { recursive: true });
  const timestamp = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(path.join(sessionDir, "session.jsonl"), `${JSON.stringify({
    type: "session", version: 3, id: "feature", timestamp, cwd: checkout,
  })}\n${JSON.stringify({
    type: "message", id: "first", parentId: null, timestamp, message: { role: "user", content: "Notes" },
  })}\n`);

  const [live] = await listAllSessions();
  assert.equal(live.projectRoot, repo);
  assert.equal(isExistingFilePathAllowed(repoFile, await getAllowedFileRoots()), true);

  git("worktree", "remove", checkout);
  // Model a project-cache TTL expiry with a still-cached display catalogue.
  globalThis.__piProjectCache.get(checkout).expiresAt = 0;
  delete globalThis.__piAllowedRootsCache;
  const roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(repoFile, roots), false);
  assert.equal(isFilePathAllowed(checkout, roots), true, "the session still records its original cwd");

  // Rebuilding the display catalogue still groups this removed sibling under the repo.
  const [removed] = await listAllSessions({ force: true });
  assert.equal(removed.projectRoot, repo);
  assert.equal(removed.isWorktree, true);
  delete globalThis.__piAllowedRootsCache;
  assert.equal(isExistingFilePathAllowed(repoFile, await getAllowedFileRoots()), false);

  allowFileRoot(repo);
  assert.equal(isExistingFilePathAllowed(repoFile, await getAllowedFileRoots()), true);
});

test("resolves the target first and stops at the first matching lexical root", async (t) => {
  const { isExistingPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const target = path.join(allowed, "file.txt");
  const missing = path.join(allowed, "missing.txt");
  fs.mkdirSync(allowed);
  fs.writeFileSync(target, "file");
  const roots = new Set([path.join(base, "unrelated"), allowed, base]);
  const realpathSync = fs.realpathSync;
  const calls = [];
  t.mock.method(fs, "realpathSync", (name) => {
    calls.push(name);
    return realpathSync(name);
  });

  assert.equal(isExistingPathWithinRoots(target, roots), true);
  assert.deepEqual(calls.splice(0), [target, allowed]);
  assert.equal(isExistingPathWithinRoots(missing, roots), false);
  assert.deepEqual(calls, [missing]);
});

test("falls back to another canonical root and resolves that root afresh on each check", async (t) => {
  const { isExistingPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const destination = path.join(base, "destination");
  const other = path.join(base, "other");
  for (const dir of [allowed, destination, other]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(destination, "file.txt"), "file");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const link = path.join(allowed, "link");
  const alias = path.join(base, "alias");
  fs.symlinkSync(destination, link, linkType);
  fs.symlinkSync(destination, alias, linkType);
  const target = path.join(link, "file.txt");
  const roots = new Set([path.join(base, "stale"), allowed, alias]);

  assert.equal(isExistingPathWithinRoots(target, roots), true);
  // unlink removes the link itself (a junction on Windows too); some Node releases' rmSync
  // follows a link to a folder and refuses it with EISDIR.
  fs.unlinkSync(alias);
  fs.symlinkSync(other, alias, linkType);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});

test("rejects an existing path that escapes an allowed root through a symlink", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const link = path.join(allowed, "link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "secret.txt");
  const roots = new Set([allowed]);

  assert.equal(isPathWithinRoots(target, roots), true);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});

test("rejects a `..` that climbs out beside a link's target", async (t) => {
  const { hasParentDirectorySegment, isExistingPathWithinRoots } = await loadSubject();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(path.join(outside, "linked"), { recursive: true });
  fs.symlinkSync(path.join(outside, "linked"), path.join(allowed, "link"), process.platform === "win32" ? "junction" : "dir");
  const roots = new Set([allowed]);

  // realpathSync reads `allowed/link/..` as `allowed`; opening it lists `outside`.
  const climb = `${allowed}${path.sep}link${path.sep}..`;
  assert.equal(isExistingPathWithinRoots(climb, roots), false);
  assert.equal(isExistingPathWithinRoots(path.join(allowed, "link"), new Set([allowed, outside])), true);

  assert.equal(hasParentDirectorySegment("/a/b/../c"), true);
  assert.equal(hasParentDirectorySegment("C:\\a\\..\\c"), true);
  assert.equal(hasParentDirectorySegment("/a/..b/c.."), false);
  if (process.platform !== "win32") assert.equal(hasParentDirectorySegment("/a/b\\..\\c"), false);
});

test("detects NTFS stream syntax in Windows paths while preserving colons in POSIX paths", async () => {
  const { hasWindowsStreamSegment } = await loadSubject();

  assert.equal(hasWindowsStreamSegment("C:\\repo\\src\\a.txt"), false);
  assert.equal(hasWindowsStreamSegment("C:/repo/src/a.txt"), false);
  assert.equal(hasWindowsStreamSegment("\\\\server\\share\\repo\\a.txt"), false);
  assert.equal(hasWindowsStreamSegment("\\\\?\\C:\\repo\\a.txt"), false);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\.git::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\.git:$I30:$INDEX_ALLOCATION\\config"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\wt::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\file.txt::$DATA"), true);
  assert.equal(hasWindowsStreamSegment("C:\\repo\\file.txt:hidden"), true);
  assert.equal(hasWindowsStreamSegment("\\\\server\\share\\wt::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("\\\\?\\C:\\repo\\wt::$INDEX_ALLOCATION"), true);
  assert.equal(hasWindowsStreamSegment("/tmp/12:30.log"), process.platform === "win32");
});
