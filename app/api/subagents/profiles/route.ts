import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSubagentExtensionGrants, packageFamily, type SubagentExtensionGrant } from "@/lib/subagent-extension-grants";
import { subagentExtensionFileKey, subagentExtensionOwner } from "@/lib/subagent-extension-owner";
import { addExplicitResources, readSubagentResourceCatalog } from "@/lib/subagent-resource-catalog";
import { existsSync } from "fs";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import {
  deleteSubagentProfile,
  listSubagentProfileSources,
  saveSubagentProfile,
  type SubagentProfile,
  type SubagentWritableScope,
} from "@/lib/subagents";
import { writeDisabledBuiltInSubagent } from "@/lib/subagent-settings";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

async function validateCwd(cwd: unknown): Promise<string> {
  if (typeof cwd !== "string" || !cwd || !existsSync(cwd)) throw new Error("Valid cwd required");
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw new Error("Access denied");
  return cwd;
}

function validateScope(scope: unknown): SubagentWritableScope {
  if (scope !== "global" && scope !== "project") throw new Error("scope must be global or project");
  return scope;
}

/** A built-in has no file to save or delete, but its switch is persisted all the same. */
function validateToggleScope(scope: unknown): SubagentWritableScope | "builtin" {
  if (scope === "builtin") return scope;
  if (scope !== "global" && scope !== "project") throw new Error("scope must be global, project, or builtin");
  return scope;
}

export async function GET(req: Request) {
  try {
    const cwd = await validateCwd(new URL(req.url).searchParams.get("cwd"));
    return NextResponse.json({ profiles: listSubagentProfileSources(cwd) });
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

async function validateGrantChanges(cwd: string, profile: Omit<SubagentProfile, "scope" | "filePath">,
  edits: unknown, defaults: unknown): Promise<[SubagentExtensionGrant[] | undefined, SubagentExtensionGrant[] | undefined]> {
  if (edits !== undefined && !isSubagentExtensionGrants(edits, false)) throw new Error("Invalid extension tool grants");
  if (defaults !== undefined && (!isSubagentExtensionGrants(defaults, false) || defaults.some((grant) => grant.tools !== "all"))) throw new Error("Invalid default extension tool grants");
  if (![...edits ?? [], ...defaults ?? []].some((grant) => packageFamily(grant.owner))) return [edits, defaults];
  // Freeze the server's observed entry and siblings, not client-supplied package aliases.
  const agentDir = getAgentDir();
  const catalog = await readSubagentResourceCatalog(cwd, agentDir);
  if (Array.isArray(profile.extensions) && profile.extensions.every((entry) => typeof entry === "string")) {
    addExplicitResources(catalog, { extensions: profile.extensions, skills: false }, cwd, agentDir);
  }
  const entries = catalog.extensions.map(({ path, metadata }) => ({ owner: subagentExtensionOwner(path, metadata), path }));
  const bind = (grant: SubagentExtensionGrant): SubagentExtensionGrant => {
    const family = packageFamily(grant.owner);
    if (!family) return grant;
    const matches = entries.filter((entry) => entry.owner === grant.owner);
    const fileKey = matches.length === 1 ? subagentExtensionFileKey(matches[0].path) : undefined;
    if (!fileKey) throw new Error("Extension package entry is no longer uniquely available");
    const siblings = entries.flatMap(({ owner }) => owner && owner !== grant.owner && packageFamily(owner) === family ? [owner] : []);
    return { owner: grant.owner, tools: grant.tools, fileKey, siblings };
  };
  return [edits?.map(bind), defaults?.map(bind)];
}

export async function PUT(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      scope?: unknown;
      profile?: Omit<SubagentProfile, "scope" | "filePath">;
      cloneFrom?: { scope?: unknown; name?: unknown };
      extensionGrantEdits?: unknown;
      extensionGrantDefaults?: unknown;
    };
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (!body.profile || typeof body.profile.name !== "string") {
      return NextResponse.json({ error: "profile required" }, { status: 400 });
    }
    const cloneFrom = body.cloneFrom ? listSubagentProfileSources(cwd).find((source) => source.scope === body.cloneFrom?.scope && source.name === body.cloneFrom?.name) : undefined;
    if (body.cloneFrom && !cloneFrom) throw new Error("Clone source not found");
    const [edits, defaults] = await validateGrantChanges(cwd, body.profile, body.extensionGrantEdits, body.extensionGrantDefaults);
    return NextResponse.json({ profile: saveSubagentProfile(cwd, scope, body.profile, cloneFrom, edits, defaults) });
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : message === "Cannot clone over an existing profile" ? 409 : 400 });
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; scope?: unknown; name?: unknown; enabled?: unknown };
    const cwd = await validateCwd(body.cwd);
    const scope = validateToggleScope(body.scope);
    if (typeof body.name !== "string") return NextResponse.json({ error: "name required" }, { status: 400 });
    if (typeof body.enabled !== "boolean") return NextResponse.json({ error: "enabled required" }, { status: 400 });
    const name = body.name;
    const source = listSubagentProfileSources(cwd).find((profile) =>
      profile.scope === scope && profile.name.toLowerCase() === name.toLowerCase()
    );
    if (!source) return NextResponse.json({ error: "Agent profile not found" }, { status: 404 });
    if (scope === "builtin") {
      writeDisabledBuiltInSubagent(source.name, !body.enabled);
      return NextResponse.json({ profile: { ...source, enabled: body.enabled } });
    }
    // The writer derives its target from cwd/scope/name, never from source.filePath.
    // `source` already carries the local role capabilities (codeMode/loadMcp/mcpServers/
    // skills/extensions/allowParentModelOverride), so a partial PATCH must not drop them.
    return NextResponse.json({ profile: saveSubagentProfile(cwd, scope, { ...source, enabled: body.enabled }) });
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; scope?: unknown; name?: unknown };
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (typeof body.name !== "string") return NextResponse.json({ error: "name required" }, { status: 400 });
    deleteSubagentProfile(cwd, scope, body.name);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}
