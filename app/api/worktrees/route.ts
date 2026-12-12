import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { addWorktree, findCurrentWorktreePath, isWorktreeRoot, listWorktrees, removeWorktree, resolveProject, WorktreeBranchInUseError, worktreeRemovalRequiresForce } from "@/lib/worktree";
import { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";
import { errorMessage } from "@/lib/errors";
import { DirectoryMutationBusyError } from "@/lib/directory-mutation";
import { cwdMissingBody } from "@/lib/missing-cwd";

/** Same gate as /api/files: only session cwds / project roots / explicitly
 *  allowed dirs may be inspected or mutated through this endpoint. */
async function checkCwdAllowed(cwd: string): Promise<NextResponse | null> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isExistingFilePathAllowed(cwd, allowedRoots)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  return null;
}

/**
 * Worktree mutations belong to a repository or worktree root, not a
 * subdirectory inside a repository: otherwise a subdirectory workspace could
 * create (and auto-allow) or delete worktrees of its enclosing repository.
 */
async function checkWorktreeRootAllowed(cwd: string): Promise<NextResponse | null> {
  const isRoot = await isWorktreeRoot(cwd);
  if (isRoot === null) {
    return NextResponse.json({ error: "Could not verify repository or worktree root" }, { status: 400 });
  }
  if (!isRoot) {
    return NextResponse.json(
      { error: "Worktrees can only be managed from a repository or worktree root" },
      { status: 403 },
    );
  }
  return null;
}

/** True when `repoRoot`'s worktree list answers and `cwd` is none of its checkouts. */
async function isRemovedFrom(repoRoot: string, cwd: string): Promise<boolean> {
  try {
    return findCurrentWorktreePath(await listWorktrees(repoRoot), cwd) === null;
  } catch {
    return false;
  }
}

// GET /api/worktrees?cwd=  →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees, removedWorktree? }
export async function GET(req: Request) {
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    // A removed worktree's folder is gone, so the existing-path check below
    // would refuse it as outside the roots: answer the typed refusal instead,
    // for a path the roots allow by name, so a new session leaves it (#1875).
    if (!existsSync(cwd) && isFilePathAllowed(cwd, await getAllowedFileRoots())) {
      return NextResponse.json(cwdMissingBody(cwd), { status: 400 });
    }
    const denied = await checkCwdAllowed(cwd);
    if (denied) return denied;

    const project = await resolveProject(cwd);
    let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
    let currentWorktreePath: string | null = null;
    let isGit = true;
    let isTopLevel = false;
    let removedWorktree = false;
    try {
      const listed = await listWorktrees(cwd);
      // Cached project metadata describes checkout grouping, not authority.
      // A bare root has no checkout top-level, and a .bare project's root
      // need not be a path in the list at all.
      isTopLevel = await isWorktreeRoot(cwd, listed) === true;
      if (isTopLevel) {
        worktrees = listed;
        currentWorktreePath = findCurrentWorktreePath(listed, cwd);
        // Make the verified worktrees browsable even before they have a session.
        for (const w of worktrees) allowFileRoot(w.path);
      }
    } catch {
      isGit = false;
      // Git refused a folder resolveProject() takes for a linked worktree:
      // maybe one removed with its folder still standing (an interrupted
      // removal, or something that recreated it), no place for a new session
      // just as when the folder is gone (#1875, #1925). Consult the repository
      // only if it is independently allowed; grouping is not a grant. Its
      // listing must answer, since Git also fails for some live worktrees.
      removedWorktree = project.isWorktree
        && !(await checkCwdAllowed(project.projectRoot))
        && await isRemovedFrom(project.projectRoot, cwd);
    }
    return NextResponse.json({
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
      isGit,
      isTopLevel,
      currentWorktreePath,
      worktrees,
      ...(removedWorktree ? { removedWorktree: true } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
//   409 { code: "branch_in_use", branch, worktreePath } when another worktree has the branch,
//   code "branch_worktree_missing" when that worktree's folder is gone (git worktree prune clears it)
//   409 { code: "directory_busy" } when an overlapping mutation is still running
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    const result = await addWorktree(body.cwd, body.branch);
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof DirectoryMutationBusyError) {
      return NextResponse.json({ error: message, code: "directory_busy" }, { status: 409 });
    }
    if (error instanceof WorktreeBranchInUseError) {
      return NextResponse.json(
        {
          error: message,
          code: error.missing ? "branch_worktree_missing" : "branch_in_use",
          branch: error.branch,
          worktreePath: error.worktreePath,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

// DELETE /api/worktrees  body: { cwd, path, force? }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.path || typeof body.path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    await removeWorktree(body.cwd, body.path, body.force === true);
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof DirectoryMutationBusyError) {
      return NextResponse.json({ error: message, code: "directory_busy" }, { status: 409 });
    }
    // Git refuses some worktree removals without --force, including worktrees
    // with submodule state. Surface that so the UI can offer confirmation.
    const dirty = worktreeRemovalRequiresForce(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
