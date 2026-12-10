import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-at-path-")));
const workspace = path.join(base, "workspace");
const project = path.join(workspace, "project");
const sibling = path.join(workspace, "sibling");
const separate = path.join(base, "separate");
const unapproved = path.join(base, "unapproved");

for (const dir of [separate, unapproved]) {
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "sample.txt"), "");
}

fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.writeFileSync(path.join(project, "src", "app.ts"), "");
fs.mkdirSync(path.join(sibling, "sub"), { recursive: true });
fs.writeFileSync(path.join(sibling, "sub", "inner.ts"), "");
fs.writeFileSync(path.join(sibling, "note.md"), "");
fs.writeFileSync(path.join(sibling, "with space.txt"), "");
fs.writeFileSync(path.join(sibling, ".hidden"), "");
fs.mkdirSync(path.join(sibling, ".git"));
fs.writeFileSync(path.join(sibling, ".git", "HEAD"), "");
fs.writeFileSync(path.join(sibling, ".DS_Store"), "");
const big = path.join(workspace, "big");
fs.mkdirSync(big);
for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(big, `file-${String(i).padStart(3, "0")}.txt`), "");

// Only these fixture directories are approved. Do not scan personal sessions.
const previousRootsCache = globalThis.__piAllowedRootsCache;
globalThis.__piAllowedRootsCache = { roots: new Set([workspace, separate]), expiresAt: Infinity };
test.after(() => {
  globalThis.__piAllowedRootsCache = previousRootsCache;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { GET } = await jiti.import("./route.ts");
const { NextRequest } = await jiti.import("next/server");

async function browse(cwd, rawPath) {
  const url = new URL("http://localhost/api/file-index/browse");
  url.searchParams.set("cwd", cwd);
  if (rawPath !== undefined) url.searchParams.set("path", rawPath);
  const response = await GET(new NextRequest(url));
  return { status: response.status, body: await response.json() };
}

test("suggests the directory a typed segment names, folders first", async () => {
  assert.deepEqual((await browse(project, "../sib")).body.entries, [
    { path: "../sibling", isDir: true },
  ]);
  assert.deepEqual((await browse(project, "../sibling/no")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
});

test("matches a name by substring or letters in order", async () => {
  assert.deepEqual((await browse(project, "../sibling/ote")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
  assert.deepEqual((await browse(project, "../sibling/sub/nner")).body.entries, [
    { path: "../sibling/sub/inner.ts", isDir: false },
  ]);
  // "nt" appears in order in "note.md" but not in any other entry.
  assert.deepEqual((await browse(project, "../sibling/nt")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
});

test("lists files and folders in an approved directory, .git and .DS_Store out", async () => {
  const { status, body } = await browse(project, "../sibling/");
  assert.equal(status, 200);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.entries, [
    { path: "../sibling/sub", isDir: true },
    { path: "../sibling/.hidden", isDir: false },
    { path: "../sibling/note.md", isDir: false },
    { path: "../sibling/with space.txt", isDir: false },
  ]);
  assert.deepEqual((await browse(project, "../sibling/sub/")).body.entries, [
    { path: "../sibling/sub/inner.ts", isDir: false },
  ]);
});

test("an absolute path lists as absolute", async () => {
  const { body } = await browse(project, `${sibling}${path.sep}`);
  assert.deepEqual(body.entries[0], { path: `${sibling}${path.sep}sub`, isDir: true });
  assert.equal(body.entries.length, 4);
});

test("a separately approved directory is searchable without approving its parent", async () => {
  assert.deepEqual(await browse(project, `${separate}${path.sep}`), {
    status: 200,
    body: { entries: [{ path: `${separate}${path.sep}sample.txt`, isDir: false }], truncated: false },
  });
  const empty = { status: 200, body: { entries: [], truncated: false } };
  assert.deepEqual(await browse(project, "../../sep"), empty);
  assert.deepEqual(await browse(project, `${unapproved}${path.sep}`), empty);
});

test("directory links are searchable only when their resolved directory is also approved", async () => {
  fs.symlinkSync(separate, path.join(project, "approved-link"), "junction");
  fs.symlinkSync(unapproved, path.join(project, "unapproved-link"), "junction");
  assert.deepEqual(await browse(project, "./approved-link/"), {
    status: 200,
    body: { entries: [{ path: "./approved-link/sample.txt", isDir: false }], truncated: false },
  });
  assert.deepEqual(await browse(project, "./unapproved-link/"), {
    status: 200,
    body: { entries: [], truncated: false },
  });
});

test("a prefix that names nothing yet lists no entries, not an error", async () => {
  const empty = { status: 200, body: { entries: [], truncated: false } };
  // A missing directory, a path through a file, and a token without a directory part.
  assert.deepEqual(await browse(project, "../missing"), empty);
  assert.deepEqual(await browse(project, "../sibling/note.md/"), empty);
  assert.deepEqual(await browse(project, "src"), empty);
});

test("caps a large directory and says so", async () => {
  const { body } = await browse(project, "../big/");
  assert.equal(body.entries.length, 200);
  assert.equal(body.truncated, true);
  assert.deepEqual(body.entries[0], { path: "../big/file-000.txt", isDir: false });
});

test("refuses a request without a cwd or a path, and an over-long path rather than cutting it", async () => {
  assert.equal((await browse("", "../sibling")).status, 400);
  assert.equal((await browse("relative/cwd", "../sibling")).status, 400);
  assert.equal((await browse(project, undefined)).status, 400);
  assert.equal((await browse(project, "../sibling/" + "x".repeat(600))).status, 400);
});
