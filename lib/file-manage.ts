import fs from "fs";
import path from "path";
import { DirectoryMutationBusyError, reserveDirectoryMutation } from "./directory-mutation";
import { hasParentDirectorySegment, hasWindowsStreamSegment, isPathWithinRoots, resolveRealRoots } from "./path-security";
import { isGitName, validateUploadFileNames } from "./file-upload";

/**
 * The explorer's three writes besides uploads: create a folder, move or rename
 * an entry, delete one. Every path is resolved through the allow-list the way
 * uploads are, and an entry is always handled by name inside its real parent,
 * so a link is moved or deleted itself, never what it points to.
 */
export class FileManageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Check every filesystem component, not just those below a browsing grant. */
export function refuseGitPath(target: string): void {
  const absolute = path.resolve(target);
  // Use native filesystem rules. A drive or UNC server/share on Windows is
  // the volume root, not a directory entry.
  if (absolute.slice(path.parse(absolute).root.length).split(path.sep).some(isGitName)) {
    throw new FileManageError(403, "Cannot change .git");
  }
}

function validateEntryName(name: unknown): string {
  if (typeof name !== "string") throw new FileManageError(400, "name must be a string");
  if (isGitName(name)) throw new FileManageError(400, `Cannot use the name ${name}`);
  const error = validateUploadFileNames([name]);
  if (error) throw new FileManageError(400, error);
  return name;
}

/** A directory inside the allowed roots, after resolving links on both sides. */
export function resolveManagedDirectory(directory: string, allowedRoots: Set<string>): string {
  // A body path reaches here verbatim: `..` is collapsed before links are followed (#748).
  if (hasParentDirectorySegment(directory) || hasWindowsStreamSegment(directory) || !isPathWithinRoots(directory, allowedRoots)) {
    throw new FileManageError(403, "Access denied");
  }
  refuseGitPath(directory);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw new FileManageError(404, "Folder not found");
  }
  if (!stat.isDirectory()) throw new FileManageError(400, "Not a folder");
  const realDirectory = fs.realpathSync(directory);
  if (hasWindowsStreamSegment(realDirectory) || !isPathWithinRoots(realDirectory, resolveRealRoots(allowedRoots))) {
    throw new FileManageError(403, "Access denied");
  }
  refuseGitPath(realDirectory);
  return realDirectory;
}

export interface ManagedEntry {
  path: string;
  stat: fs.Stats;
}

/**
 * An entry inside the allowed roots, named inside its real parent: the path
 * is that entry, a link itself rather than its target, and `stat` is its
 * `lstat`. The file viewer's save checks its file the same way.
 */
export function resolveManagedEntry(entryPath: string, allowedRoots: Set<string>): ManagedEntry {
  const name = path.basename(entryPath);
  if (!name || name === "." || hasParentDirectorySegment(entryPath) || hasWindowsStreamSegment(entryPath)) {
    throw new FileManageError(403, "Access denied");
  }
  refuseGitPath(entryPath);
  const parent = resolveManagedDirectory(path.dirname(entryPath), allowedRoots);
  const resolved = path.join(parent, name);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new FileManageError(404, "Not found");
  }
  // Retain protection for registered projects, even ones without Git metadata.
  if (stat.isDirectory()) {
    for (const root of resolveRealRoots(allowedRoots)) {
      if (isPathWithinRoots(root, new Set([resolved]))) {
        throw new FileManageError(403, "Cannot change a folder that holds a project");
      }
    }
  }
  return { path: resolved, stat };
}

const MAX_SCAN_DIRECTORIES = 4_096;
const MAX_SCAN_ENTRIES = 50_000;
const MAX_SCAN_MS = 2_000;

function incompleteInspection(): FileManageError {
  return new FileManageError(403, "Cannot safely inspect the entire folder");
}

/** Inspect physical descendants only. Marker contents and Git config are never read. */
async function inspectDirectoryForGit(directory: string): Promise<void> {
  const pending = [directory];
  let directories = 1;
  let entries = 0;
  const deadline = performance.now() + MAX_SCAN_MS;
  try {
    while (pending.length > 0) {
      if (performance.now() >= deadline) throw incompleteInspection();
      const current = pending.pop()!;
      // A queued directory may have changed type since its parent was read.
      if (!(await fs.promises.lstat(current)).isDirectory()) throw incompleteInspection();
      const dir = await fs.promises.opendir(current);
      try {
        let hasHead = false;
        let hasObjects = false;
        let hasRefs = false;
        while (true) {
          const child = await dir.read();
          if (performance.now() >= deadline) throw incompleteInspection();
          if (!child) break;
          if (++entries > MAX_SCAN_ENTRIES) throw incompleteInspection();
          if (isGitName(child.name)) {
            throw new FileManageError(403, "Cannot change a folder that holds a .git marker");
          }
          // Standard bare Git layout, including a linked object store or reftable.
          // Recognize the shape conservatively, without validating the files.
          const name = child.name.toLowerCase();
          const link = child.isSymbolicLink();
          const folder = child.isDirectory();
          if (name === "head" && (child.isFile() || link)) hasHead = true;
          if (name === "objects" && (folder || link)) hasObjects = true;
          if ((name === "refs" || name === "reftable") && (folder || link)) hasRefs = true;
          if (hasHead && hasObjects && hasRefs) {
            throw new FileManageError(403, "Cannot change a folder that holds a bare Git repository");
          }
          if (folder && !link) {
            // A name decoded with replacement may not address the directory read.
            if (child.name.includes("\uFFFD") || ++directories > MAX_SCAN_DIRECTORIES) {
              throw incompleteInspection();
            }
            pending.push(path.join(current, child.name));
          }
        }
      } finally {
        await dir.close();
      }
    }
    if (performance.now() >= deadline) throw incompleteInspection();
  } catch (error) {
    if (error instanceof FileManageError) throw error;
    throw incompleteInspection();
  }
}

async function inspectDirectoryEntry(source: string, entry: ManagedEntry, allowedRoots: Set<string>): Promise<void> {
  await inspectDirectoryForGit(entry.path);
  // Catch straightforward replacement of the source during the async scan.
  // This is not a filesystem lock or an atomic snapshot of its descendants.
  const current = resolveManagedEntry(source, allowedRoots);
  if (current.path !== entry.path || !current.stat.isDirectory()
    || current.stat.dev !== entry.stat.dev || current.stat.ino !== entry.stat.ino) {
    throw incompleteInspection();
  }
}

function foldName(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

export async function createDirectory(parent: string, name: unknown, allowedRoots: Set<string>): Promise<string> {
  const directory = resolveManagedDirectory(parent, allowedRoots);
  const target = path.join(directory, validateEntryName(name));
  try {
    await fs.promises.mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new FileManageError(409, `${path.basename(target)} already exists`);
    }
    throw error;
  }
  return target;
}

function reserveFileMutation(...paths: string[]): () => void {
  try {
    return reserveDirectoryMutation(paths);
  } catch (error) {
    if (error instanceof DirectoryMutationBusyError) throw new FileManageError(409, error.message);
    throw error;
  }
}

/** Moves an entry into `destination` under `name`; a rename keeps the destination. */
export async function moveEntry(
  source: string,
  destination: string,
  name: unknown,
  allowedRoots: Set<string>,
): Promise<string> {
  const entry = resolveManagedEntry(source, allowedRoots);
  const directory = resolveManagedDirectory(destination, allowedRoots);
  const target = path.join(directory, validateEntryName(name));
  if (target === entry.path) return target;
  const directoryEntry = entry.stat.isDirectory();
  if (!directoryEntry && !entry.stat.isSymbolicLink()) return renameEntry(entry, target);
  if (directoryEntry && isPathWithinRoots(directory, new Set([entry.path]))) {
    throw new FileManageError(400, "Cannot move a folder into itself");
  }

  // A worktree may use a link by name; reserve that entry, not its referent.
  const release = reserveFileMutation(entry.path, target);
  try {
    if (directoryEntry) {
      await inspectDirectoryEntry(source, entry, allowedRoots);
      if (resolveManagedDirectory(destination, allowedRoots) !== directory) throw incompleteInspection();
    }
    return renameEntry(entry, target);
  } finally {
    release();
  }
}

function renameEntry(entry: ManagedEntry, target: string): string {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(target);
  } catch {
    existing = null;
  }
  // On a case-insensitive disk `a` → `A` finds the entry itself: that rename
  // is allowed. Only a name that differs in case (or Unicode form) can be the
  // entry itself; another name on the same inode is a hard link, and
  // rename() onto it would do nothing and report success.
  const sameEntry = existing !== null
    && existing.ino === entry.stat.ino
    && existing.dev === entry.stat.dev
    && foldName(target) === foldName(entry.path);
  if (existing && !sameEntry) {
    throw new FileManageError(409, `${path.basename(target)} already exists there`);
  }
  // rename() replaces an existing file, so the check above and the rename run
  // with nothing awaited between them.
  try {
    fs.renameSync(entry.path, target);
  } catch (error) {
    // Two project folders on different disks: a move there is a copy and a
    // delete, which the explorer does not do.
    if ((error as NodeJS.ErrnoException).code === "EXDEV") {
      throw new FileManageError(400, "Cannot move between disks");
    }
    throw error;
  }
  return target;
}

/**
 * `asFile`: the user was asked about a file. Git lists a repository inside
 * this one, and a submodule, as one changed path like a file's: deleting that
 * would take the whole folder with it.
 */
export async function deleteEntry(source: string, allowedRoots: Set<string>, asFile = false): Promise<void> {
  const entry = resolveManagedEntry(source, allowedRoots);
  const directoryEntry = entry.stat.isDirectory();
  if (asFile && directoryEntry) {
    throw new FileManageError(409, "This is a folder. Delete it from the file tree.");
  }
  if (!directoryEntry && !entry.stat.isSymbolicLink()) {
    await fs.promises.rm(entry.path);
    return;
  }
  const release = reserveFileMutation(entry.path);
  try {
    if (directoryEntry) await inspectDirectoryEntry(source, entry, allowedRoots);
    await fs.promises.rm(entry.path, { recursive: directoryEntry });
  } finally {
    release();
  }
}
