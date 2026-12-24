import { realpathSync } from "node:fs";
import { isAbsolute, normalize, relative, sep } from "node:path";
import { parseNpmSource } from "./npm-source";

type ExtensionSource = { source: string; scope: string; origin: string; baseDir?: string };
const approvedEntries = new WeakMap<object, string>();
const resolvedEntries = new WeakMap<object, string>();

/** Restricted loads import a canonical path; retain the selected catalog slot for tool rules. */
export function rememberSubagentExtensionEntry(extension: object, path: string): void {
  approvedEntries.set(extension, path);
}

export function loadedSubagentExtensionEntry(extension: { path: string }): string {
  return approvedEntries.get(extension) ?? extension.path;
}

/** Both SDK loading paths can expose a logical slot distinct from the loaded file. */
export function loadedSubagentExtensionAlias(extension: { path: string }): string {
  const entry = approvedEntries.get(extension);
  if (entry && entry !== extension.path) return entry;
  const cached = resolvedEntries.get(extension);
  if (cached) return cached;
  let physical = extension.path;
  try { if (isAbsolute(physical)) physical = realpathSync(physical); } catch { /* preserve SDK path */ }
  resolvedEntries.set(extension, physical);
  return physical;
}

export function subagentExtensionFileKey(path: string): string | undefined {
  return isAbsolute(path) ? JSON.stringify(["file", normalize(path)]) : undefined;
}

/** An exact external entry, independent of aliases and npm version pins. */
export function subagentExtensionOwner(path: string, source?: ExtensionSource): string | undefined {
  if (!source || !isAbsolute(path)) return undefined;
  const file = normalize(path);
  if (source.origin === "package" && source.baseDir) {
    const entry = relative(source.baseDir, file);
    if (entry && entry !== ".." && !entry.startsWith(`..${sep}`) && !isAbsolute(entry)) {
      const npm = parseNpmSource(source.source);
      // Non-npm packages have a resolved installation root. Relative declarations
      // like ./pkg are not identities; Git refs may change without moving that root.
      const key = npm ? `npm:${npm.name}` : normalize(source.baseDir);
      return JSON.stringify([source.scope, "package", key, entry.split(sep).join("/")]);
    }
  }
  return subagentExtensionFileKey(file);
}
