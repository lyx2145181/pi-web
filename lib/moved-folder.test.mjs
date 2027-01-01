import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { planMovedFolderLink } = await createJiti(import.meta.url).import("./moved-folder.ts");

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-moved-folder-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the old path becomes a link to the new folder, subfolders included", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "new name", "sub"), { recursive: true });
  const link = planMovedFolderLink(join(dir, "old"), join(dir, "new name"));
  assert.equal(existsSync(join(dir, "old")), false, "planning writes nothing");
  link.create();
  assert.equal(realpathSync(join(dir, "old", "sub")), join(dir, "new name", "sub"));
});

test("a project moved a second time links the end of the chain and replaces no link", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "b"));
  symlinkSync(join(dir, "b"), join(dir, "a"), "junction");
  renameSync(join(dir, "b"), join(dir, "c"));
  const link = planMovedFolderLink(join(dir, "a"), join(dir, "c"));
  assert.equal(link.path, join(dir, "b"));
  link.create();
  assert.equal(realpathSync(join(dir, "a")), join(dir, "c"));
  assert.ok(lstatSync(join(dir, "a")).isSymbolicLink());
  assert.equal(join(readlinkSync(join(dir, "a"))), join(dir, "b"));
});

test("an alias with '..' after a symlink depends on the physical missing entry", { skip: process.platform === "win32" }, (t) => {
  const dir = scratch(t);
  const real = join(dir, "real");
  const target = join(dir, "new");
  const alias = join(dir, "alias");
  mkdirSync(join(real, "sub"), { recursive: true });
  mkdirSync(target);
  symlinkSync(join(real, "sub"), join(dir, "bridge"), "dir");
  symlinkSync("bridge/../missing", alias, "dir");
  const link = planMovedFolderLink(join(real, "missing"), target);
  assert.equal(link.affectsCwd(alias), true);
  assert.equal(link.affectsCwd(join(dir, "missing")), false);
  assert.equal(link.affectsCwd(target), false);
  link.create();
  assert.equal(realpathSync.native(alias), target);
});

test("refusals leave the disk as it was", (t) => {
  const dir = scratch(t);
  const refused = (cwd, target, code) => assert.throws(() => planMovedFolderLink(cwd, target), (error) => error.code === code, code);
  mkdirSync(join(dir, "new"));
  writeFileSync(join(dir, "file"), "");
  refused(join(dir, "old"), join(dir, "nowhere"), "cwd-invalid");
  refused(join(dir, "old"), join(dir, "file"), "cwd-invalid");
  refused(join(dir, "new"), join(dir, "new"), "cwd-exists");
  refused(join(dir, "file"), join(dir, "new"), "cwd-exists");
  refused(join(dir, "gone", "old"), join(dir, "new"), "parent-missing");
  // A link that leads back to itself has no missing end.
  symlinkSync(join(dir, "loop"), join(dir, "loop"), "junction");
  refused(join(dir, "loop"), join(dir, "new"), "cwd-exists");
  // `<repo>-worktrees/<dir>` beside its repository: removed, not moved.
  mkdirSync(join(dir, "repo", ".git"), { recursive: true });
  mkdirSync(join(dir, "repo-worktrees"));
  refused(join(dir, "repo-worktrees", "branch"), join(dir, "new"), "removed-worktree");
  assert.throws(() => planMovedFolderLink(join(dir, "repo", ".git", "missing"), join(dir, "new")),
    (error) => error.status === 403);
});

test("linking a moved project cannot occupy a configured nested worktree slot", (t) => {
  const dir = scratch(t);
  const previous = process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "/.sandbox/./checkouts/";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
    else process.env.PI_WEB_WORKTREE_BASE_SUFFIX = previous;
  });
  const repo = join(dir, "repo");
  const checkouts = join(repo, ".sandbox", "checkouts");
  const alias = join(dir, "alias");
  const target = join(dir, "new");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(checkouts, { recursive: true });
  mkdirSync(target);
  symlinkSync(checkouts, alias, "junction");
  for (const base of [checkouts, alias]) {
    const old = join(base, "branch");
    assert.throws(() => planMovedFolderLink(old, target), (error) => error.code === "removed-worktree");
    assert.equal(existsSync(old), false);
  }
  for (const suffix of ["/", "/./"]) {
    process.env.PI_WEB_WORKTREE_BASE_SUFFIX = suffix;
    const old = join(repo, "branch");
    assert.throws(() => planMovedFolderLink(old, target), (error) => error.code === "removed-worktree", suffix);
    assert.equal(existsSync(old), false);
  }
  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "/.sandbox/./checkouts/";
  const ordinary = planMovedFolderLink(join(repo, "ordinary"), target);
  ordinary.create();
  assert.equal(realpathSync(ordinary.path), target);
});
