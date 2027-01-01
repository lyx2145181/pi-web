import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-manage-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./[...path]/route.ts");
const { POST: postWorktree } = await jiti.import("../worktrees/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { DirectoryMutationBusyError, reserveDirectoryMutation } = await jiti.import("../../../lib/directory-mutation.ts");
const { NextRequest } = await jiti.import("next/server");

function fixture(...extraRoots) {
  const root = fs.mkdtempSync(path.join(base, "project-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.txt"), "a");
  fs.writeFileSync(path.join(root, "b.txt"), "b");
  globalThis.__piAllowedRootsCache = {
    roots: new Set([root, ...extraRoots.map((r) => path.join(root, r))]),
    expiresAt: Date.now() + 60_000,
  };
  return root;
}

async function call(target, type, body = {}) {
  const encoded = encodeFilePathForApi(target);
  const response = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=${type}`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
  return { status: response.status, data: await response.json() };
}

test("mkdir, rename, move and delete inside the project", async () => {
  const root = fixture();
  assert.equal((await call(root, "mkdir", { name: "docs" })).status, 200);
  assert.ok(fs.statSync(path.join(root, "docs")).isDirectory());
  assert.equal((await call(root, "mkdir", { name: "docs" })).status, 409);

  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: root, name: "c.txt" })).status, 200);
  assert.equal(fs.readFileSync(path.join(root, "c.txt"), "utf8"), "b");

  assert.equal((await call(path.join(root, "c.txt"), "move", { destination: path.join(root, "src"), name: "c.txt" })).status, 200);
  assert.ok(fs.existsSync(path.join(root, "src", "c.txt")));

  const moved = path.join(root, "docs", "moved");
  assert.equal((await call(path.join(root, "src"), "move", { destination: path.dirname(moved), name: "moved" })).status, 200);
  assert.equal(fs.existsSync(path.join(root, "src")), false);
  assert.equal(fs.readFileSync(path.join(moved, "c.txt"), "utf8"), "b");
  assert.equal((await call(moved, "delete")).status, 200);
  assert.equal(fs.existsSync(moved), false);
});

test("a folder is not deleted when the question was about a file", async () => {
  // A repository inside the project is one changed path to Git, like a file.
  const root = fixture();
  const { status, data } = await call(path.join(root, "src"), "delete", { isDir: false });
  assert.equal(status, 409);
  assert.match(data.error, /This is a folder/);
  assert.equal(fs.readFileSync(path.join(root, "src", "a.txt"), "utf8"), "a");
  assert.equal((await call(path.join(root, "b.txt"), "delete", { isDir: false })).status, 200);
  assert.equal((await call(path.join(root, "src"), "delete", { isDir: true })).status, 200);
});

test("a move never replaces an existing entry", async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "src", "b.txt"), "other");
  const { status } = await call(path.join(root, "b.txt"), "move", { destination: path.join(root, "src"), name: "b.txt" });
  assert.equal(status, 409);
  assert.equal(fs.readFileSync(path.join(root, "src", "b.txt"), "utf8"), "other");
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "b");
});

test("refuses a folder into itself, paths in names, .git and `..`", async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "src", "inner"));
  assert.equal((await call(path.join(root, "src"), "move", { destination: path.join(root, "src", "inner"), name: "src" })).status, 400);
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: root, name: "../b.txt" })).status, 400);
  assert.equal((await call(root, "mkdir", { name: ".git" })).status, 400);
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: `${root}/src/..`, name: "x.txt" })).status, 403);
});

test("refuses writes outside the roots and on the project folder", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: outside, name: "b.txt" })).status, 403);
  assert.equal((await call(outside, "mkdir", { name: "x" })).status, 403);
  assert.ok(fs.existsSync(path.join(root, "b.txt")));

  // Registered ordinary projects are protected, including their containers.
  const container = path.join(root, "projects");
  const project = path.join(container, "ordinary");
  fs.mkdirSync(project, { recursive: true });
  globalThis.__piAllowedRootsCache.roots.add(project);
  await assertFolderProtected(project, "Cannot change a folder that holds a project");
  await assertFolderProtected(container, "Cannot change a folder that holds a project");
});

test("Windows management rejects stream paths and names", { skip: process.platform !== "win32" }, async () => {
  const root = fixture();
  const project = path.join(root, "wt");
  fs.mkdirSync(project);
  const file = path.join(project, "keep.txt");
  fs.writeFileSync(file, "keep");
  globalThis.__piAllowedRootsCache.roots.add(project);

  assert.equal((await call(`${project}::$INDEX_ALLOCATION`, "delete")).status, 403);
  assert.equal((await call(`${project}:$I30:$INDEX_ALLOCATION`, "delete")).status, 403);
  assert.equal((await call(path.join(root, "src::$INDEX_ALLOCATION"), "mkdir", { name: "x" })).status, 403);
  assert.equal((await call(root, "mkdir", { name: "bad:stream" })).status, 400);
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: root, name: "b.txt:hidden" })).status, 400);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
});

test("a link is deleted itself, not its target", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  assert.equal((await call(path.join(root, "link"), "delete")).status, 200);
  assert.equal(fs.existsSync(path.join(root, "link")), false);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep");
});

async function assertFolderProtected(folder, error) {
  const renamed = `${path.basename(folder)}-renamed`;
  const parent = path.dirname(folder);
  assert.deepEqual(await call(folder, "move", { destination: parent, name: renamed }), { status: 403, data: { error } });
  assert.deepEqual(await call(folder, "delete"), { status: 403, data: { error } });
  assert.ok(fs.lstatSync(folder).isDirectory());
  assert.equal(fs.existsSync(path.join(parent, renamed)), false);
}

const gitMarkerError = "Cannot change a folder that holds a .git marker";
const template = fs.mkdirSync(path.join(base, "empty-template"), { recursive: true });

function git(cwd, ...args) {
  execFileSync("git", ["-c", `init.templateDir=${template}`, "-c", `core.hooksPath=${template}`,
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: base,
      USERPROFILE: base,
      XDG_CONFIG_HOME: base,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: os.devNull,
    },
    timeout: 10_000,
  });
}

test("unregistered clone, linked worktree and bare repo folders cannot be moved or removed", async () => {
  const root = fixture();
  const origin = fs.mkdtempSync(path.join(base, "origin-"));
  git(origin, "init");
  git(origin, "commit", "--allow-empty", "-m", "Fixture");
  const container = path.join(root, "nested");
  fs.mkdirSync(container);
  const clone = path.join(container, "clone");
  const worktree = path.join(container, "checkout");
  // Keep the two refusal reasons independent of directory enumeration order.
  const bare = path.join(root, "store");
  git(container, "clone", "--quiet", origin, clone);
  git(origin, "worktree", "add", "--quiet", "--detach", worktree);
  git(container, "clone", "--quiet", "--bare", origin, bare);

  assert.ok(fs.lstatSync(path.join(clone, ".git")).isDirectory());
  assert.ok(fs.lstatSync(path.join(worktree, ".git")).isFile());
  await assertFolderProtected(clone, gitMarkerError);
  await assertFolderProtected(worktree, gitMarkerError);
  await assertFolderProtected(container, gitMarkerError);
  await assertFolderProtected(bare, "Cannot change a folder that holds a bare Git repository");
  const bareOnly = path.join(root, "bare-only");
  fs.mkdirSync(bareOnly);
  git(bareOnly, "init", "--bare", "store");
  await assertFolderProtected(bareOnly, "Cannot change a folder that holds a bare Git repository");

  const note = path.join(clone, "note.txt");
  fs.writeFileSync(note, "ordinary checkout file");
  assert.equal((await call(note, "move", { destination: clone, name: "renamed.txt" })).status, 200);
  const renamed = path.join(clone, "renamed.txt");
  assert.equal(fs.readFileSync(renamed, "utf8"), "ordinary checkout file");
  assert.equal((await call(renamed, "delete")).status, 200);
  assert.equal(fs.existsSync(renamed), false);
});

test("a case-normalized malformed Git marker is reserved without reading or following it", async () => {
  const root = fixture();
  const folder = path.join(root, "src");
  const marker = path.join(folder, ".GiT");
  fs.writeFileSync(marker, "not a gitfile");
  await assertFolderProtected(folder, gitMarkerError);
  assert.equal(fs.readFileSync(marker, "utf8"), "not a gitfile");
  fs.unlinkSync(marker);
  const linkTarget = path.join(root, "vanished");
  fs.mkdirSync(linkTarget);
  fs.symlinkSync(linkTarget, marker, "junction");
  fs.rmdirSync(linkTarget);
  await assertFolderProtected(folder, gitMarkerError);
  assert.ok(fs.lstatSync(marker).isSymbolicLink());
});

test("moving and deleting directory links does not inspect or mutate their targets", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "linked-checkout-"));
  const marker = path.join(outside, ".git");
  fs.writeFileSync(marker, "keep");
  const folder = path.join(root, "src");
  const link = path.join(root, "link");
  fs.symlinkSync(outside, link, "junction");
  assert.equal((await call(link, "move", { destination: folder, name: "link" })).status, 200);
  assert.ok(fs.lstatSync(path.join(folder, "link")).isSymbolicLink());
  assert.equal((await call(folder, "move", { destination: root, name: "moved" })).status, 200);
  assert.equal((await call(path.join(root, "moved"), "delete")).status, 200);
  assert.equal(fs.existsSync(path.join(root, "moved")), false);
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
});

test("a worktree reservation protects the base link entry but not other links to its target", async () => {
  const root = fixture();
  const storage = path.join(root, "storage");
  const baseLink = path.join(root, "repo-worktrees");
  const otherLink = path.join(root, "other-link");
  const renamed = path.join(root, "renamed");
  fs.mkdirSync(storage);
  fs.writeFileSync(path.join(storage, "keep.txt"), "keep");
  fs.symlinkSync(storage, baseLink, "junction");
  fs.symlinkSync(storage, otherLink, "junction");

  // Hold the same lexical and physical paths as addWorktree, without running Git.
  const release = reserveDirectoryMutation([path.join(baseLink, "checkout"), path.join(storage, "checkout")]);
  try {
    for (const result of [await call(baseLink, "move", { destination: root, name: "renamed" }),
      await call(baseLink, "delete")]) {
      assert.deepEqual(result, { status: 409, data: { error: "An overlapping folder operation is in progress; try again" } });
    }
    assert.ok(fs.lstatSync(baseLink).isSymbolicLink());
    assert.equal(fs.existsSync(renamed), false);
    assert.equal((await call(otherLink, "delete")).status, 200);
  } finally {
    release();
  }
  assert.equal((await call(baseLink, "move", { destination: root, name: "renamed" })).status, 200);
  assert.equal((await call(renamed, "delete")).status, 200);
  assert.equal(fs.readFileSync(path.join(storage, "keep.txt"), "utf8"), "keep");
});

test("mutation reservations compare name aliases using platform rules", () => {
  for (const [name, alias, collide] of [
    ["Checkout", "checkout", process.platform === "darwin" || process.platform === "win32"],
    ["Caf\u00e9", "Cafe\u0301", process.platform === "darwin"],
  ]) {
    const release = reserveDirectoryMutation([path.join(base, name, "child")]);
    const acquireAlias = () => reserveDirectoryMutation([path.join(base, alias)]);
    try {
      if (collide) assert.throws(acquireAlias, DirectoryMutationBusyError);
      else acquireAlias()();
    } finally {
      release();
    }
  }
});

test("a held directory move blocks worktree creation at its aliased destination, not a sibling", { timeout: 15_000 }, async (t) => {
  const root = fixture();
  const repo = path.join(root, "repo");
  const storage = path.join(root, "storage");
  const linkedBase = `${repo}-worktrees`;
  const source = path.join(root, "src");
  const target = path.join(storage, "occupied");
  fs.mkdirSync(repo);
  fs.mkdirSync(storage);
  fs.symlinkSync(storage, linkedBase, "junction");
  git(repo, "init");
  git(repo, "config", "core.hooksPath", template);
  git(repo, "commit", "--allow-empty", "-m", "Fixture");
  for (const [key, value] of Object.entries({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  async function createWorktree(branch) {
    const response = await postWorktree(new Request("http://localhost/api/worktrees", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repo, branch }),
    }));
    return { status: response.status, data: await response.json() };
  }

  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const opendir = fs.promises.opendir;
  // The gate, not elapsed time, drives this test. Budget checks have their own tests.
  t.mock.method(performance, "now", () => 0);
  t.mock.method(fs.promises, "opendir", async (directory) => {
    if (directory === source) {
      entered.resolve();
      await unblock.promise;
    }
    return opendir(directory);
  });
  const move = call(source, "move", { destination: storage, name: "occupied" });
  let outcome;
  const busy = "An overlapping folder operation is in progress; try again";
  try {
    await Promise.race([entered.promise, move.then((result) => assert.fail(`Move returned before scanning: ${JSON.stringify(result)}`))]);
    assert.deepEqual(await call(source, "delete"), { status: 409, data: { error: busy } });
    assert.deepEqual(await createWorktree("occupied"), { status: 409, data: { error: busy, code: "directory_busy" } });
    assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "a");
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(repo, ".git", "refs", "heads", "occupied")), false);

    const disjoint = await createWorktree("available");
    assert.deepEqual(disjoint, { status: 200, data: { path: path.join(linkedBase, "available"), branch: "available" } });
    assert.ok(fs.statSync(path.join(storage, "available", ".git")).isFile());
  } finally {
    unblock.resolve();
    outcome = await move;
  }
  assert.equal(outcome.status, 200);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(path.join(target, "a.txt"), "utf8"), "a");
  assert.equal((await createWorktree("occupied")).status, 400); // no stale reservation
});

test("directory mutations fail closed when a nested directory cannot be opened", async (t) => {
  const root = fixture();
  const source = path.join(root, "src");
  const unreadable = path.join(source, "unreadable");
  fs.mkdirSync(unreadable);
  const opendir = fs.promises.opendir;
  let denied = 0;
  t.mock.method(fs.promises, "opendir", (directory) => {
    if (directory === unreadable) {
      denied++;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return opendir(directory);
  });
  await assertFolderProtected(source, "Cannot safely inspect the entire folder");
  assert.equal(denied, 2);
  assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "a");
});

test("directory mutations fail closed when inspection exhausts its directory budget", async (t) => {
  const root = fixture();
  const source = path.join(root, "src");
  const entriesRead = [];
  t.mock.method(fs.promises, "opendir", async (directory) => {
    assert.equal(directory, source);
    let index = 0;
    return {
      async read() {
        return { name: `dir-${index++}`, isDirectory: () => true, isSymbolicLink: () => false };
      },
      async close() { entriesRead.push(index); },
    };
  });
  await assertFolderProtected(source, "Cannot safely inspect the entire folder");
  assert.deepEqual(entriesRead, [4_096, 4_096]);
  assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "a");
});

test("a move across disks says so", async (t) => {
  const root = fixture();
  t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  });
  const { status, data } = await call(path.join(root, "b.txt"), "move", { destination: path.join(root, "src"), name: "b.txt" });
  assert.equal(status, 400);
  assert.equal(data.error, "Cannot move between disks");
});

test(".git and anything in it are refused, in any case", async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref");
  // `.GIT`, `.git.`, and NTFS stream forms are `.git` on a case-insensitive disk and on Windows.
  for (const name of [".git", ".GIT", ".Git", ".git.", ".git::$INDEX_ALLOCATION", ".git:$I30:$INDEX_ALLOCATION", ".git::$DATA", "GIT~1", "git~1."]) {
    assert.equal((await call(path.join(root, name), "delete")).status, 403, name);
    assert.equal((await call(root, "mkdir", { name })).status, 400, name);
    assert.equal((await call(path.join(root, "b.txt"), "move", { destination: root, name })).status, 400, name);
  }
  assert.equal((await call(path.join(root, ".git", "HEAD"), "delete")).status, 403);
  assert.equal((await call(path.join(root, ".GIT", "HEAD"), "delete")).status, 403);
  assert.equal((await call(path.join(root, ".git::$INDEX_ALLOCATION", "HEAD"), "delete")).status, 403);
  assert.equal((await call(path.join(root, ".git:$I30:$INDEX_ALLOCATION", "HEAD"), "delete")).status, 403);
  assert.equal((await call(path.join(root, ".git", "HEAD"), "move", { destination: root, name: "HEAD" })).status, 403);
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: path.join(root, ".git", "hooks"), name: "pre-commit" })).status, 403);
  assert.equal((await call(path.join(root, "b.txt"), "move", { destination: path.join(root, ".git::$INDEX_ALLOCATION", "hooks"), name: "pre-commit" })).status, 403);
  assert.equal((await call(path.join(root, ".git"), "mkdir", { name: "x" })).status, 403);
  assert.equal((await call(path.join(root, ".git::$INDEX_ALLOCATION"), "mkdir", { name: "x" })).status, 403);
  assert.equal(fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8"), "ref");
  assert.equal(fs.existsSync(path.join(root, ".git", "hooks", "pre-commit")), false);
  assert.ok(fs.existsSync(path.join(root, "b.txt")));
});

test("registered roots and path aliases do not exempt .git ancestors", async () => {
  const root = fixture(".git", path.join(".git", "hooks"), "alias");
  const hooks = path.join(root, ".git", "hooks");
  const alias = path.join(root, "alias");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "keep.txt"), "keep");
  fs.symlinkSync(hooks, alias, "junction");
  for (const folder of [hooks, alias]) {
    assert.equal((await call(folder, "mkdir", { name: "new" })).status, 403);
    assert.equal((await call(path.join(folder, "keep.txt"), "delete")).status, 403);
    assert.equal((await call(path.join(root, "b.txt"), "move", { destination: folder, name: "b.txt" })).status, 403);
  }
  assert.equal(fs.readFileSync(path.join(hooks, "keep.txt"), "utf8"), "keep");
  assert.equal((await call(alias, "delete")).status, 200);
  assert.equal(fs.readFileSync(path.join(hooks, "keep.txt"), "utf8"), "keep");
});

test("a move onto a hard link of the same file is refused, not a silent no-op", async () => {
  const root = fixture();
  fs.linkSync(path.join(root, "b.txt"), path.join(root, "y.txt"));
  const { status } = await call(path.join(root, "b.txt"), "move", { destination: root, name: "y.txt" });
  assert.equal(status, 409);
  assert.ok(fs.existsSync(path.join(root, "b.txt")));
});
