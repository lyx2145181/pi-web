import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);

// Where a worktree's folder goes is a setting, so one inherited from the environment would move
// the checkouts these tests assert the place of.
delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;

// Real paths: `inferRemovedWorktree()` resolves the repo it infers, and the temp folder
// is a link on macOS.
const root = realpathSync(await mkdtemp(join(tmpdir(), "pi-web-models-worktree-")));
const agentDir = join(root, "agent");
const repo = join(root, "repo");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousOffline = process.env.PI_OFFLINE;
const preservedEnv = {};
for (const key of ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
  if (key in process.env) {
    preservedEnv[key] = process.env[key];
    delete process.env[key];
  }
}
process.env.PI_CODING_AGENT_DIR = agentDir;
// The list is served from the SDK's own data and the models.json below, so the route
// never reaches for the network here.
process.env.PI_OFFLINE = "1";

await mkdir(agentDir, { recursive: true });
await writeFile(join(agentDir, "models.json"), JSON.stringify({
  providers: {
    acme: {
      baseUrl: "https://example.invalid/v1",
      apiKey: "sk-test",
      api: "openai-completions",
      models: [{ id: "one", name: "Acme One" }],
    },
  },
}, null, 2));

// A worktree folder is `<repoRoot>-worktrees/<dir>` (what `addWorktree()` makes), and the
// sibling holding `.git` is the repo its removal is inferred back to.
async function initRepo(name) {
  const path = join(root, name);
  await execFileAsync("git", ["init", path]);
  return path;
}
await initRepo("repo");

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
delete globalThis.__piWebProviderModelCatalog;
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { invalidateModelsCache } = await jiti.import("../../../lib/models-cache.ts");
const { getModelRuntimeWithExtensions, invalidateModelRuntimeWithExtensions } = await jiti.import("../../../lib/model-runtime.ts");
const { ProjectTrustStore } = await jiti.import("@earendil-works/pi-coding-agent");
const { GET } = await jiti.import("./route.ts");
const { PUT: putDefaultModel } = await jiti.import("./default/route.ts");
// The repo of the removed worktree below is a project some session named, which is what
// makes it an allowed root; the fallback never adds one of its own.
allowFileRoot(repo);

after(async () => {
  for (const [key, val] of Object.entries(preservedEnv)) {
    process.env[key] = val;
  }
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = previousOffline;
  await rm(root, { recursive: true, force: true });
});

async function models(cwd, scope) {
  const url = `http://localhost/api/models?cwd=${encodeURIComponent(cwd)}${scope ? `&scope=${encodeURIComponent(scope)}` : ""}`;
  const response = await GET(new Request(url, { headers: { host: "localhost" } }));
  return { status: response.status, body: await response.json() };
}

test("a removed worktree is listed from the repo it branched from", async () => {
  // A finished subagent run: its worktree is gone, its session still names it as the cwd.
  const removed = join(`${repo}-worktrees`, "pi-web-agent-abc");

  const fromRemoved = await models(removed);
  const fromRepo = await models(repo);

  assert.equal(fromRemoved.status, 200);
  // Not merely some list: the same one the repo answers, which is what a session that ran
  // without worktree isolation gets, plus the folder that is gone: a prompt there is still
  // refused, so the composer shows its banner before one is sent (#1891).
  const { missingCwd, ...list } = fromRemoved.body;
  assert.equal(missingCwd, removed);
  assert.deepEqual(list, fromRepo.body);
  assert.equal(fromRepo.body.missingCwd, undefined, "a folder that exists is never reported gone");
  assert.deepEqual(fromRemoved.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"], "an empty list would make the comparison say nothing");
});

test("the repo a removed worktree falls back to is authorized as any other cwd", async () => {
  // A repo no session and no `allowFileRoot()` ever named.
  const unknown = await initRepo("unknown");
  const denied = await models(join(`${unknown}-worktrees`, "pi-web-agent-abc"));
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { error: "Access denied" });

  // Granting the worktree folder — what `addWorktree()` does for a live one — is not a
  // grant for the repo: the folder the fallback answers from is the one checked.
  const granted = join(`${unknown}-worktrees`, "granted-only");
  allowFileRoot(granted);
  assert.equal((await models(granted)).status, 403);
});

test("a missing folder that is not a removed worktree of a repo is refused as before", async () => {
  const missing = join(root, "never-existed");
  const gone = await models(missing);
  assert.equal(gone.status, 400);
  assert.equal(gone.body.error, `Directory does not exist: ${missing}`);
  // Typed, so the composer does not call it a model error (#1422).
  assert.equal(gone.body.reason, "cwd-missing");
  assert.equal(gone.body.cwd, missing);

  // The `-worktrees` name alone is not enough: there has to be a repo to fall back to.
  const orphan = await models(join(`${root}-worktrees`, "orphan"));
  assert.equal(orphan.status, 400);
  assert.equal(orphan.body.error, `Directory does not exist: ${join(`${root}-worktrees`, "orphan")}`);
});

test("honors ?scope=all on demand and reports isScoped accurately", async () => {
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      acme: {
        name: "Acme Gateway",
        baseUrl: "https://example.invalid/v1",
        apiKey: "sk-test",
        api: "openai-completions",
        models: [
          { id: "one", name: "Acme One" },
          { id: "two", name: "Acme Two" },
        ],
      },
    },
  }, null, 2));

  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    enabledModels: ["acme/one"],
  }, null, 2));
  invalidateModelsCache();

  try {
    const scoped = await models(repo);
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.isScoped, true);
    assert.deepEqual(scoped.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"]);
    assert.deepEqual(scoped.body.modelList.map((m) => m.providerName), ["Acme Gateway"]);

    const all = await models(repo, "all");
    assert.equal(all.status, 200);
    assert.equal(all.body.isScoped, false);
    assert.deepEqual(
      all.body.modelList.map((m) => `${m.provider}:${m.id}`),
      ["acme:one", "acme:two"],
    );
    assert.deepEqual(all.body.modelList.map((m) => m.providerName), ["Acme Gateway", "Acme Gateway"]);

    // Caches are independent: scoped call still returns scoped models
    const scopedAgain = await models(repo);
    assert.equal(scopedAgain.status, 200);
    assert.equal(scopedAgain.body.isScoped, true);
    assert.deepEqual(scopedAgain.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"]);
  } finally {
    await rm(join(agentDir, "settings.json"), { force: true });
    invalidateModelsCache();
  }
});

test("loads global providers and applies only trusted project settings and extensions", async (t) => {
  const projectCounterKey = "__piWebModelsRouteProjectCounter";
  const untrustedFlagKey = "__piWebModelsRouteUntrustedRan";
  globalThis[projectCounterKey] = 0;
  globalThis[untrustedFlagKey] = false;

  const globalExtDir = join(agentDir, "extensions");
  await mkdir(globalExtDir, { recursive: true });
  await writeFile(join(globalExtDir, "global-provider.ts"), `
export default function (pi: any) {
  pi.registerProvider("global-ext", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "GLOBAL_EXT_KEY",
    api: "openai-completions",
    models: [{ id: "g1", name: "Global Ext 1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
  });
}
`);

  const projPlain = await initRepo("proj-plain");
  const projSettingsOnly = await initRepo("proj-settings-only");
  const projUntrusted = await initRepo("proj-untrusted");
  const projTrustedExt = await initRepo("proj-trusted-ext");
  for (const dir of [projPlain, projSettingsOnly, projUntrusted, projTrustedExt]) {
    allowFileRoot(dir);
  }

  const trustStore = new ProjectTrustStore(agentDir);

  // A trusted project can scope the selector even without any local extension.
  await mkdir(join(projSettingsOnly, ".pi"), { recursive: true });
  await writeFile(join(projSettingsOnly, ".pi", "settings.json"), JSON.stringify({
    enabledModels: ["acme/one"],
  }));
  trustStore.set(projSettingsOnly, true);

  // Untrusted project with .pi/extensions and .pi/settings.json: neither may run or apply.
  await mkdir(join(projUntrusted, ".pi", "extensions"), { recursive: true });
  await writeFile(join(projUntrusted, ".pi", "settings.json"), JSON.stringify({
    enabledModels: ["acme/one"],
  }));
  await writeFile(join(projUntrusted, ".pi", "extensions", "evil.ts"), `
export default function () {
  (globalThis as any)[${JSON.stringify(untrustedFlagKey)}] = true;
}
`);

  // Load a provider from a relative source named by this project's settings.
  await mkdir(join(projTrustedExt, ".pi"), { recursive: true });
  await writeFile(join(projTrustedExt, ".pi", "settings.json"), JSON.stringify({
    extensions: ["./local-provider.ts"],
  }));
  await writeFile(join(projTrustedExt, ".pi", "local-provider.ts"), `
export default function (pi: any) {
  (globalThis as any)[${JSON.stringify(projectCounterKey)}] += 1;
  pi.registerProvider("project-ext", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "PROJECT_EXT_KEY",
    api: "openai-completions",
    models: [{ id: "p1", name: "Project Ext 1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
  });
}
`);
  trustStore.set(projTrustedExt, true);

  invalidateModelsCache();
  t.after(async () => {
    delete globalThis[projectCounterKey];
    delete globalThis[untrustedFlagKey];
    delete globalThis.__piWebProviderModelCatalog;
    delete globalThis.__piWebProviderNameCatalog;
    await rm(globalExtDir, { recursive: true, force: true });
    invalidateModelsCache();
  });

  const plain = await models(projPlain);
  assert.equal(plain.status, 200);
  assert.ok(plain.body.modelList.some((m) => m.provider === "global-ext" && m.id === "g1"));

  const sOnly = await models(projSettingsOnly);
  assert.equal(sOnly.status, 200);
  assert.deepEqual(sOnly.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"]);

  const untrusted = await models(projUntrusted);
  assert.equal(untrusted.status, 200);
  assert.equal(globalThis[untrustedFlagKey], false, "untrusted project extension must not run");
  assert.ok(untrusted.body.modelList.some((m) => m.provider === "global-ext"), "untrusted .pi/settings.json enabledModels must be ignored");

  const trustedExt = await models(projTrustedExt);
  assert.equal(trustedExt.status, 200);
  assert.equal(globalThis[projectCounterKey], 1, "trusted project extension runs");
  assert.ok(trustedExt.body.modelList.some((m) => m.provider === "project-ext" && m.id === "p1"));

});

test("a stalled offline refresh in Settings does not block folder model reads or default writes", async (t) => {
  const gateKey = "__piWebModelRefreshGate";
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  globalThis[gateKey] = { entered, release, claim: true, armed: false };
  const extensionsDir = join(agentDir, "extensions");
  const stallFile = join(extensionsDir, "stall.ts");
  const cwd = join(root, "independent-models");
  await mkdir(extensionsDir, { recursive: true });
  await mkdir(cwd);
  allowFileRoot(cwd);
  await writeFile(stallFile, `
export default function (pi: any) {
  const gate = (globalThis as any)[${JSON.stringify(gateKey)}];
  const firstRuntime = gate.claim;
  gate.claim = false;
  pi.registerProvider("stall-provider", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "STALL_PROVIDER_KEY",
    api: "openai-completions",
    models: [],
    async refreshModels() {
      if (firstRuntime && gate.armed) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return [];
    },
  });
}
`);
  invalidateModelRuntimeWithExtensions();
  t.after(async () => {
    delete globalThis[gateKey];
    await rm(stallFile, { force: true });
    invalidateModelRuntimeWithExtensions();
    invalidateModelsCache();
  });

  await getModelRuntimeWithExtensions();
  globalThis[gateKey].armed = true;
  const stalled = getModelRuntimeWithExtensions();
  const deadline = new AbortController();
  const expired = delay(10_000, undefined, { signal: deadline.signal }).then(
    () => assert.fail("folder model routes did not complete during the stalled refresh"),
    () => {},
  );
  let requests;
  try {
    await Promise.race([entered.promise, expired]);
    requests = Promise.all([
      models(cwd),
      putDefaultModel(new Request("http://localhost/api/models/default", {
        method: "PUT",
        headers: { host: "localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, provider: "acme", modelId: "one" }),
      })),
    ]);
    const [listing, saved] = await Promise.race([requests, expired]);
    assert.equal(listing.status, 200);
    assert.ok(listing.body.modelList.some((m) => m.provider === "acme" && m.id === "one"));
    assert.equal(saved.status, 200);
  } finally {
    deadline.abort();
    release.resolve();
    await Promise.allSettled([stalled, requests]);
  }
});
