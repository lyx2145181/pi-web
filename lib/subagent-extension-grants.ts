import { parseNpmSource } from "./npm-source";

export interface SubagentExtensionGrant {
  owner: string;
  tools: "all" | string[];
  /** Other entries already present in this package when Custom was saved. */
  siblings?: string[];
  /** A package entry can also be selected as a file after it leaves discovery. */
  fileKey?: string;
}

export function isSubagentExtensionGrants(value: unknown, requireFileKeys = true): value is SubagentExtensionGrant[] {
  if (!Array.isArray(value)) return false;
  const owners = new Set<string>();
  return value.every((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).some((key) => key !== "owner" && key !== "tools" && key !== "siblings" && key !== "fileKey")
      || !readOwnerKey(entry.owner) || owners.has(entry.owner)
      || (requireFileKeys && entry.tools !== "all" && packageFamily(entry.owner) && entry.fileKey === undefined)
      || (entry.fileKey !== undefined && (!packageFamily(entry.owner) || readOwnerKey(entry.fileKey)?.[0] !== "file"))
      || (entry.siblings !== undefined && !(Array.isArray(entry.siblings) && entry.siblings.every((sibling: unknown) => typeof sibling === "string" && !!packageFamily(entry.owner) && packageFamily(entry.owner) === packageFamily(sibling))))
      || !(entry.tools === "all" || (Array.isArray(entry.tools) && entry.tools.every(isExtensionGrantToolName)))) return false;
    owners.add(entry.owner);
    return true;
  });
}

/** Exact SDK tool names, not selector expressions. */
export function isExtensionGrantToolName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
}

export interface SubagentExtensionLike {
  path: string;
  alternatePath?: string;
  grantFileKey?: string;
  sourceInfo?: { source?: string; origin?: string };
  tools: Map<string, unknown>;
}

/**
 * Normalize one `ext:` selector to its body: a trailing slash and a trailing star-segment
 * are dropped, so `ext:name`, `ext:name/` and `ext:name/*` are one selector. Shared by the
 * allow list and the deny list so the two cannot disagree on what a selector means.
 */
function normalizeExtensionSelector(selector: string): string {
  const body = selector.slice(4).trim().replace(/\/+$/, "");
  return body.endsWith("/*") ? body.slice(0, -2) : body;
}

function extensionPathParts(extension: SubagentExtensionLike): { parentDir: string; baseName: string } {
  const segments = extension.path.replaceAll("\\", "/").split("/");
  return {
    parentDir: segments.at(-2) ?? extension.path,
    baseName: (segments.at(-1) ?? "").replace(/\.[^.]+$/, ""),
  };
}

/**
 * The source a file belongs to. Only package resources have a real identity in
 * `sourceInfo.source`; top-level ones all carry the shared constant `"local"` (settings
 * entry) or `"auto"` (auto-discovered), so they fall back to their own path — otherwise
 * every unrelated local extension would look like one unit to the name gate below.
 */
function extensionSourceKey(extension: SubagentExtensionLike): string {
  const info = extension.sourceInfo;
  const source = info?.source?.trim();
  return source && info?.origin === "package" ? source : extension.path;
}

/**
 * Every spelling an `ext:<name>` selector could use for one extension: the file's parent
 * directory, its basename, and — for package resources only — the npm source name and that
 * name without its scope (a pinned `npm:@scope/pkg@1.2.3` contributes `@scope/pkg`, not the
 * pin). `"local"` / `"auto"` are deliberately never candidates: they are shared constants,
 * so accepting them would turn `ext:local` into "every local extension".
 */
export function extensionCandidateNames(extension: SubagentExtensionLike, includeAlternate = false): string[] {
  const { parentDir, baseName } = extensionPathParts(extension);
  const names = [parentDir, baseName];
  if (includeAlternate && extension.alternatePath) {
    const alternate = extensionPathParts({ ...extension, path: extension.alternatePath });
    names.push(alternate.parentDir, alternate.baseName);
  }
  const info = extension.sourceInfo;
  if (info?.origin === "package") {
    const source = (info.source ?? "").trim();
    const packageName = parseNpmSource(source)?.name ?? source;
    names.push(packageName, packageName.replace(/^@[^/]+\//, ""));
  }
  return [...new Set(names.map((name) => name.toLowerCase()).filter(Boolean))];
}

/**
 * Map each candidate name to the set of sources that can offer it. A name claimed by more
 * than one source is not addressable: `index.ts`, a shared `extensions/` directory and two
 * packages collapsing to the same unscoped name (`@a/tool`, `@b/tool`) are all common, and
 * a selector for one of them would otherwise grant tools from unrelated extensions. Several
 * files of the `same` source may share a name — they are one unit, not a collision.
 */
export function extensionNameOwners(extensions: readonly SubagentExtensionLike[]): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const extension of extensions) {
    const owner = extensionSourceKey(extension);
    for (const name of extensionCandidateNames(extension)) {
      const claimed = owners.get(name) ?? new Set<string>();
      claimed.add(owner);
      owners.set(name, claimed);
    }
  }
  return owners;
}

interface ExtensionSelectorMatch {
  name: string;
  toolName?: string;
}

/**
 * Resolve one selector against the addressable names found across `every` loaded extension,
 * keeping the longest match, and return the tool name it asked for (if any). Resolving names
 * per extension instead would let `ext:@scope/pkg` bind to the shorter, unrelated name
 * `@scope` offered by a different extension. Extension names are case-insensitive; tool
 * names are matched exactly as authored.
 */
function resolveExtensionSelector(
  selector: string,
  addressableNames: Iterable<string>,
): ExtensionSelectorMatch | null {
  const lower = selector.toLowerCase();
  let best: string | undefined;
  for (const name of addressableNames) {
    if (lower !== name && !lower.startsWith(`${name}/`)) continue;
    if (best === undefined || name.length > best.length) best = name;
  }
  if (best === undefined) return null;
  const toolName = lower === best ? undefined : selector.slice(best.length + 1) || undefined;
  return { name: best, ...(toolName === undefined ? {} : { toolName }) };
}

function isAbsoluteSlot(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)[^\0]+$/.test(path) && !path.split(/[\\/]/).some((part) => part === "." || part === "..");
}

function readOwnerKey(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parts: unknown = JSON.parse(value);
    if (!Array.isArray(parts) || !parts.every((part) => typeof part === "string") || JSON.stringify(parts) !== value) return undefined;
    if (parts.length === 2 && parts[0] === "file" && isAbsoluteSlot(parts[1])) return parts;
    if (parts.length === 4 && ["user", "project", "temporary"].includes(parts[0]) && parts[1] === "package"
      && (/^npm:(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(parts[2]) || isAbsoluteSlot(parts[2]))
      && parts[3].split("/").every((part: string) => part && part !== "." && part !== ".." && !/[\\:\0]/.test(part))) return parts;
  } catch { /* invalid serialized identity */ }
}

export function packageFamily(key: string): string | undefined {
  const parts = readOwnerKey(key);
  if (parts?.[1] === "package") return JSON.stringify(parts.slice(0, 3));
}

/** A load toggle cannot replace a dormant Custom rule with an implicit All. */
export function hasDormantCustomRestriction(owner: string, fileKey: string | undefined, grants: readonly SubagentExtensionGrant[]): boolean {
  const family = packageFamily(owner);
  return grants.some((grant) => grant.tools !== "all" && grant.owner !== owner && (
    (family && packageFamily(grant.owner) === family && !grant.siblings?.includes(owner))
    || (fileKey !== undefined && (grant.fileKey === fileKey || grant.owner === fileKey))
  ));
}

interface ResolvedTools {
  all: boolean;
  tools: string[];
  denyAll: boolean;
  denied: string[];
}

/** Use the same selector resolution for runtime and the static Settings preview. */
export function resolveSubagentExtensionGrants<T extends SubagentExtensionLike>(
  loaded: readonly T[],
  selectors: readonly string[],
  deniedSelectors: readonly string[],
  grants: readonly SubagentExtensionGrant[] = [],
  ownerKey: (extension: T) => string | undefined = () => undefined,
): Map<T, ResolvedTools> {
  const normalizeAll = (values: readonly string[]) => values
    .filter((selector) => selector.toLowerCase().startsWith("ext:"))
    .map((selector) => normalizeExtensionSelector(selector))
    .filter(Boolean);
  const wanted = normalizeAll(selectors);
  const denied = normalizeAll(deniedSelectors);
  const owners = extensionNameOwners(loaded);
  const addressable = new Set([...owners].filter(([, claimed]) => claimed.size === 1).map(([name]) => name));
  const resolveAll = (values: readonly string[], names: Iterable<string>) => values.flatMap((selector) => {
    const match = selector === "*" ? null : resolveExtensionSelector(selector, names);
    return match === null ? [] : [match];
  });
  const matches = resolveAll(wanted, addressable);
  const denials = resolveAll(denied, addressable);
  // A new exact-owner grant must not bypass a legacy deny with an ambiguous alias.
  const conservativeDenials = grants.length
    ? resolveAll(denied, [...new Set(loaded.flatMap((entry) => extensionCandidateNames(entry, true)))]) : [];
  const counts = new Map<string, number>();
  const keys = loaded.map((extension) => {
    const key = grants.length ? ownerKey(extension) : undefined;
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  // If an upgrade replaces a selected entry file, a dormant custom rule must not
  // let the replacement inherit All from the legacy default for that package.
  const missingRestrictions = grants.filter((grant) => grant.tools !== "all" && !counts.has(grant.owner));
  const names = (rules: ExtensionSelectorMatch[]) => [...new Set(rules.flatMap((rule) => rule.toolName === undefined ? [] : [rule.toolName]))];
  return new Map(loaded.map((extension, index) => {
    const key = keys[index];
    const grant = key ? grants.find((entry) => entry.owner === key) : undefined;
    const candidateNames = extensionCandidateNames(extension);
    const owned = new Set(candidateNames.filter((name) => addressable.has(name)));
    const allowed = matches.filter((match) => owned.has(match.name));
    const blocked = grant
      ? [...denials.filter((match) => owned.has(match.name)), ...conservativeDenials.filter((match) => extensionCandidateNames(extension, true).includes(match.name))]
      : denials.filter((match) => owned.has(match.name));
    const unique = grant !== undefined && counts.get(grant.owner) === 1;
    const fallback = !key || !hasDormantCustomRestriction(key, extension.grantFileKey, missingRestrictions);
    return [extension, {
      all: grant ? unique && grant.tools === "all" : fallback && (wanted.includes("*") || allowed.some((match) => match.toolName === undefined)),
      tools: grant ? unique && Array.isArray(grant.tools) ? grant.tools : [] : fallback ? names(allowed) : [],
      denyAll: denied.includes("*") || blocked.some((match) => match.toolName === undefined),
      denied: names(blocked),
    }];
  }));
}

export function selectSubagentExtensionTools<T extends SubagentExtensionLike>(
  extensions: Iterable<T>,
  selectors: readonly string[],
  deniedSelectors: readonly string[] = [],
  grants?: readonly SubagentExtensionGrant[],
  ownerKey?: (extension: T) => string | undefined,
): string[] {
  const selected = new Set<string>();
  for (const [extension, rule] of resolveSubagentExtensionGrants([...extensions], selectors, deniedSelectors, grants, ownerKey)) {
    if (rule.denyAll) continue;
    for (const name of extension.tools.keys()) {
      if ((rule.all || rule.tools.includes(name)) && !rule.denied.includes(name)) selected.add(name);
    }
  }
  return [...selected];
}
