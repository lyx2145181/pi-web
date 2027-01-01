import { lstatSync, readlinkSync, realpathSync, statSync, symlinkSync } from "fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "path";
import { reserveDirectoryMutation } from "./directory-mutation";
import { errorCode } from "./errors";
import { refuseGitPath } from "./file-manage";
import { hasParentDirectorySegment, hasWindowsStreamSegment } from "./path-security";
import { samePath } from "./paths";
import { isReservedWorktreePath } from "./worktree";

// A project folder that was moved or renamed (#2569): its sessions keep the old
// path, so a link there to the new folder brings all of them back, and no
// session file is rewritten.

export type MovedFolderRefusal = "cwd-invalid" | "cwd-exists" | "removed-worktree" | "parent-missing";

export class MovedFolderError extends Error {
  constructor(readonly code: MovedFolderRefusal, message: string, readonly path: string) {
    super(message);
    this.name = "MovedFolderError";
  }
}

const MAX_LINKS = 40;

function linkedFolderTarget(path: string): string {
  const target = readlinkSync(path);
  if (hasWindowsStreamSegment(target)) {
    throw new MovedFolderError("cwd-invalid", "Invalid old folder link target", path);
  }
  // Keep the target's components intact: if a component is a symlink,
  // the filesystem follows it before applying a subsequent '..'.
  return isAbsolute(target) ? target : realpathSync.native(dirname(path)).concat(sep, target);
}

/** Find the missing entry that prevents a cwd from resolving. A session may
 * use another alias, or a subdirectory of an alias whose target is missing. */
function firstMissingEntry(cwd: string): string | null {
  let path = resolve(cwd);
  for (let hops = 0; hops < MAX_LINKS; hops++) {
    const tail: string[] = [];
    while (true) {
      let isLink: boolean;
      try {
        isLink = lstatSync(path).isSymbolicLink();
      } catch (error) {
        const parent = dirname(path);
        if (errorCode(error) !== "ENOENT" || parent === path) return null;
        tail.push(basename(path));
        path = parent;
        continue;
      }
      if (!isLink) {
        const child = tail.pop();
        return child ? join(realpathSync.native(path), child) : null;
      }
      const target = linkedFolderTarget(path);
      path = tail.length ? target.concat(sep, tail.reverse().join(sep)) : target;
      break;
    }
  }
  return null;
}

/**
 * Where the link goes: `cwd`, or, when `cwd` is itself a link whose target is
 * gone (a project moved a second time), the end of that chain. Nothing is ever
 * there already, so no link is replaced.
 */
function missingEnd(cwd: string): string {
  if (hasParentDirectorySegment(cwd) || hasWindowsStreamSegment(cwd)) {
    throw new MovedFolderError("cwd-invalid", "Invalid old folder path", cwd);
  }
  let path = resolve(cwd);
  for (let i = 0; i < MAX_LINKS; i++) {
    let isLink: boolean;
    try {
      isLink = lstatSync(path).isSymbolicLink();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return path;
      throw error;
    }
    if (!isLink) break;
    path = linkedFolderTarget(path);
  }
  throw new MovedFolderError("cwd-exists", `The session's folder still exists: ${cwd}`, cwd);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

interface MovedFolderLink {
  path: string;
  target: string;
  affectsCwd: (cwd: string) => boolean;
  create: (beforeLink?: () => void) => void;
}

/** The link that would bring `cwd` back as `targetCwd`, both checked; `create()` makes it. */
export function planMovedFolderLink(cwd: string, targetCwd: string): MovedFolderLink {
  if (!isDirectory(targetCwd)) {
    throw new MovedFolderError("cwd-invalid", `Directory does not exist: ${targetCwd}`, targetCwd);
  }
  const path = missingEnd(cwd);
  const parent = dirname(path);
  // A removed worktree was not moved, and a link would take the folder its branch gets again.
  const refuseWorktreePath = (candidate: string) => {
    if (isReservedWorktreePath(candidate)) {
      throw new MovedFolderError("removed-worktree", `The worktree was removed: ${path}`, path);
    }
  };
  refuseWorktreePath(path);
  if (!isDirectory(parent)) {
    throw new MovedFolderError("parent-missing", `Directory does not exist: ${parent}`, parent);
  }
  const physicalPath = join(realpathSync.native(parent), basename(path));
  refuseWorktreePath(physicalPath);
  refuseGitPath(path);
  refuseGitPath(physicalPath);
  const target = realpathSync(targetCwd);
  // A junction needs no privilege on Windows, unlike a symlink; elsewhere the type is ignored.
  return {
    path, target,
    // Evaluate before creating the link, while existing paths at the target
    // and old paths blocked by this missing entry are still distinguishable.
    affectsCwd(cwd) {
      const missing = firstMissingEntry(cwd);
      return missing !== null && samePath(missing, physicalPath);
    },
    create(beforeLink) {
      const release = reserveDirectoryMutation([path, physicalPath], [target]);
      try {
        beforeLink?.();
        symlinkSync(target, physicalPath, "junction");
      } finally {
        release();
      }
    },
  };
}
