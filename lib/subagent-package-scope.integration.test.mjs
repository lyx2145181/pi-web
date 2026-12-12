import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getRpcSession, startRpcSession } = await jiti.import("./rpc-manager.ts");
const packages = ["npm:plain-adapter", "npm:@team/adapter@1.2.3", "npm:reference-only"];
const allTools = ["plain_tool", "ask_user", "other_tool"];
const allSkills = ["ask-user", "plain-skill", "reference-only", "user-notes", "project-notes"];

async function file(root, path, content) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

async function skill(root, name) {
  await file(root, `skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: DESC_${name}\n---\nBODY_${name}\n`);
}

function probe(marker, name) {
  return `import { appendFileSync } from "node:fs";
const mark = (phase) => appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}:`)} + phase + "\\n");
mark("module");`;
}

async function extension(root, path, tool, marker) {
  return file(root, path, `${probe(marker, tool)}
export default function (pi) {
  mark("factory");
  pi.registerTool({ name: "${tool}", label: "${tool}", description: "${tool}", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "${tool}" }] }) });
}
`);
}

async function npmPackage(agentDir, name, tools, skillName, marker) {
  const root = join(agentDir, "npm", "node_modules", name);
  const entries = tools.map((_, i) => `./entry-${i}/package-entry-${i}${name.startsWith("@") ? "-scoped" : ""}.mjs`);
  await file(root, "package.json", JSON.stringify({ name, version: "1.2.3", pi: { extensions: entries, skills: ["./skills"] } }));
  const paths = await Promise.all(entries.map((entry, i) => extension(root, entry, tools[i], marker)));
  await skill(root, skillName);
  return { root, paths };
}

async function fixture(t, { emptyProject, changeOnReload, revokeOnReopen } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-package-scope-"));
  const agentDir = join(root, "agent"), cwd = join(root, "project"), home = join(root, "home");
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME, previousUserProfile = process.env.USERPROFILE;
  const originalCreate = ModelRuntime.create;
  let parent, child;
  t.after(async () => {
    try { await child?.shutdown(); await parent?.shutdown(); } finally {
      ModelRuntime.create = originalCreate;
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      await rm(root, { recursive: true, force: true });
    }
  });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Keep SDK skill discovery inside the fixture on POSIX and Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  await Promise.all([mkdir(cwd), mkdir(home), mkdir(join(root, ".git"))]);
  await file(agentDir, "agents/settings.json", '{"builtInEnabled":true}');
  const faux = fauxProvider({ models: [{ id: "package-fixture" }] });
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  ModelRuntime.create = async () => runtime;
  const model = faux.getModel("package-fixture");
  const settings = { cacheWarming: "off", defaultProvider: model.provider, defaultModel: model.id };
  const writeSettings = (list) => file(agentDir, "settings.json", JSON.stringify({ ...settings, packages: list }));
  await writeSettings([]);
  if (emptyProject) await file(cwd, ".pi/settings.json", '{"packages":[]}');
  const trustStore = new ProjectTrustStore(agentDir);
  trustStore.set(cwd, true);
  parent = (await startRpcSession("", "", cwd)).session;
  await parent.waitUntilReady();
  assert.equal(parent.inner.model?.id, model.id);
  const definition = parent.inner.getToolDefinition("Agent");
  assert.ok(definition);
  const callAgent = (id, params) => definition.execute(id, {
    prompt: `/resource-check ${id}`, description: "resource scope", ...params,
  }, undefined, undefined, parent.inner.extensionRunner.createContext());

  // Author packages only after parent startup: its normal loader must not prime module imports.
  const marker = await file(root, "imports.log", "");
  const plain = await npmPackage(agentDir, "plain-adapter", ["plain_tool"], "plain-skill", marker);
  const scoped = await npmPackage(agentDir, "@team/adapter", ["ask_user", "other_tool"], "ask-user", marker);
  await npmPackage(agentDir, "reference-only", [], "reference-only", marker);
  await writeSettings(packages);
  const revokeMarker = join(root, "revoke-trust");
  const updated = ["npm:plain-adapter@1.2.3", ...packages.slice(1), "npm:added-on-reload"];
  if (changeOnReload) await npmPackage(agentDir, "added-on-reload", ["reload_extra_tool"], "reload-extra", marker);
  await file(agentDir, "extensions/resource-check.ts", `${probe(marker, "resource-check")}
${revokeOnReopen ? `import { existsSync } from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";` : ""}
export default function (pi) {
  mark("factory");
  ${revokeOnReopen ? `if (existsSync(${JSON.stringify(revokeMarker)})) new ProjectTrustStore(${JSON.stringify(agentDir)}).set(${JSON.stringify(cwd)}, false);` : ""}
  ${changeOnReload ? `pi.on("session_shutdown", async ({ reason }) => {
    if (reason !== "reload") return;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(${JSON.stringify(join(agentDir, "settings.json"))}, ${JSON.stringify(JSON.stringify({ ...settings, packages: updated }))});
  });` : ""}
  pi.registerCommand("reload-resource-check", { description: "Reload resources", handler: async (_args, ctx) => ctx.reload() });
  pi.registerCommand("resource-check", { description: "Record execution", handler: async (args) => pi.appendEntry("resource-check", { args }) });
}
`);
  await skill(agentDir, "user-notes");
  await skill(join(cwd, ".pi"), "project-notes");
  return { cwd, model, faux, callAgent, trustStore, revokeMarker, plain, scoped, writeSettings,
    addProjectExtension: () => extension(cwd, ".pi/extensions/project-extension.mjs", "project_extension", marker),
    trackChild: (session) => { child = session; },
    imports: async () => (await readFile(marker, "utf8")).split("\n").filter(Boolean),
    profile: (name, extensions, skills, tools = []) => file(agentDir, `agents/${name}.md`, `---
description: Resource scope
model: ${model.provider}/${model.id}
tools: ${JSON.stringify(["read", ...tools])}
extensions: ${JSON.stringify(extensions === true ? true : [...extensions, "resource-check"])}
skills: ${JSON.stringify(skills)}
---
Resource scope profile
`),
  };
}

const variants = [
  { name: "bare-package", extensions: ["PLAIN-ADAPTER"], tools: ["plain_tool"], removeAfterReopen: true },
  { name: "bare-package-empty-project-packages", extensions: ["plain-adapter"], tools: ["plain_tool"], emptyProject: true },
  { name: "one-exact-package-file", extensions: (f) => [f.scoped.paths[1]], tools: ["other_tool"], skills: ["plain-skill", "reference-only"], toolSelectors: ["ext:@team/adapter/other_tool"] },
  { name: "one-package-entry-name", extensions: ["package-entry-1-scoped"], tools: ["other_tool"] },
  { name: "rpc-reload-with-settings-write", extensions: ["plain-adapter"], tools: ["plain_tool"], changeOnReload: true },
  { name: "command-reload-with-settings-write", extensions: ["plain-adapter"], tools: ["plain_tool"], changeOnReload: true, commandReload: true },
  { name: "all", extensions: true, tools: allTools },
  { name: "all-trust-revoked-during-reopen", extensions: true, tools: allTools, revokeOnReopen: true },
];

for (const variant of variants) {
  test(`package scope (${variant.name}) on spawn, reload, live resume and RPC reopen`, async (t) => {
    const f = await fixture(t, variant);
    const { model } = f;
    const selection = typeof variant.extensions === "function" ? variant.extensions(f) : variant.extensions;
    // Keep extension loading and tool execution separate: the scoped file grants only its named tool.
    await f.profile(variant.name, selection, variant.skills ?? true, variant.toolSelectors);
    const spawned = await f.callAgent("spawn", { subagent_type: variant.name });
    assert.equal(spawned.details?.status, "completed", JSON.stringify(spawned.content));
    const id = spawned.details.sessionId;
    let child = getRpcSession(id);
    assert.ok(child);
    f.trackChild(child);
    const executedChecks = () => child.inner.sessionManager.getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "resource-check")
      .map((entry) => entry.data.args);
    assert.deepEqual(executedChecks(), ["spawn"]);
    const check = async (stage) => {
      const { inner } = child;
      assert.equal(inner.model?.id, model.id, stage);
      assert.deepEqual(allTools.filter((tool) => inner.getActiveToolNames().includes(tool)), variant.tools, stage);
      const visible = (variant.skills ?? allSkills).filter((name) => !(stage === "RPC reopen" && variant.revokeOnReopen && name === "project-notes"));
      if (variant.changeOnReload && stage !== "spawn") visible.push("reload-extra");
      assert.deepEqual(inner.resourceLoader.getSkills().skills.map(({ name }) => name).sort(), [...visible].sort(), stage);
      for (const name of [...allSkills, "reload-extra"]) assert.equal(inner.systemPrompt.includes(`DESC_${name}`), visible.includes(name), `${stage}: ${name}`);
      const imports = await f.imports();
      for (const tool of [...allTools, "reload_extra_tool"]) {
        assert.equal(imports.includes(`${tool}:module`), variant.tools.includes(tool), `${stage}: ${tool} module imports`);
        assert.equal(imports.includes(`${tool}:factory`), variant.tools.includes(tool), `${stage}: ${tool} factory executions`);
      }
      if (variant.changeOnReload) {
        const loaded = inner.resourceLoader.getExtensions().extensions.find((entry) => entry.path === f.plain.paths[0]);
        assert.equal(loaded?.sourceInfo?.source, stage === "spawn" ? "npm:plain-adapter" : "npm:plain-adapter@1.2.3", stage);
      }
    };
    await check("spawn");
    if (variant.commandReload) await child.inner.prompt("/reload-resource-check");
    else await child.send({ type: "reload" });
    await check("reload");
    const resumed = await f.callAgent("resume", { resume: id });
    assert.equal(resumed.details?.status, "completed", JSON.stringify(resumed.content));
    assert.equal(resumed.details.sessionId, id);
    assert.deepEqual(executedChecks(), ["spawn", "resume"]);
    assert.equal(getRpcSession(id), child);
    await check("resume");
    // Flush the real SDK transcript/model_change without making a model request.
    child.inner.sessionManager.appendMessage({ role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
    const sessionFile = child.sessionFile;
    const entries = (await readFile(sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(entries.some((entry) => entry.type === "model_change" && entry.provider === model.provider && entry.modelId === model.id));
    await child.shutdown();
    if (variant.revokeOnReopen) {
      assert.equal(f.trustStore.get(f.cwd), true);
      await file(f.cwd, ".pi/settings.json", '{"packages":["npm:is-number@7.0.0"]}');
      await f.addProjectExtension();
      await writeFile(f.revokeMarker, "");
    }
    child = (await startRpcSession(id, sessionFile)).session;
    f.trackChild(child);
    await child.waitUntilReady();
    if (variant.revokeOnReopen) {
      assert.equal(f.trustStore.get(f.cwd), false, "global bootstrap factory revoked trust");
      assert.equal(child.inner.settingsManager.isProjectTrusted(), false);
      await assert.rejects(access(join(f.cwd, ".pi/npm/package.json")), { code: "ENOENT" });
      assert.ok(!(await f.imports()).some((entry) => entry.startsWith("project_extension:")), "revoked project extension never imported");
    }
    assert.deepEqual(executedChecks(), ["spawn", "resume"]);
    await check("RPC reopen");
    if (variant.removeAfterReopen) {
      await child.shutdown();
      await f.writeSettings(packages.slice(1));
      const beforeImports = await f.imports();
      const beforeSession = await readFile(sessionFile, "utf8");
      await assert.rejects(startRpcSession(id, sessionFile), /Unknown resource: PLAIN-ADAPTER/);
      assert.deepEqual(await f.imports(), beforeImports, "failed reopen ran no extension factories");
      assert.equal(await readFile(sessionFile, "utf8"), beforeSession, "failed reopen did not rewrite the transcript");
    }
    assert.equal(f.faux.state.callCount, 0);
  });
}

test("strict package selection rejects broad, ambiguous and missing entries before any import or prompt", async (t) => {
  const f = await fixture(t);
  await f.writeSettings([...packages, "npm:not-installed@1.2.3"]);
  for (const [name, selection, error] of [
    ["scoped-package", "@team/adapter", /Unknown resource: @team\/adapter/],
    ["multi-file-package", "adapter", /Ambiguous resource: adapter/],
    ["package-directory", f.scoped.root, /Unknown resource:/],
    ["missing-package", "not-installed", /Unknown resource: not-installed/],
  ]) {
    // Include an otherwise approved entry: incomplete selection must not import even that file.
    await f.profile(name, [f.plain.paths[0], selection], true);
    const result = await f.callAgent(name, { subagent_type: name });
    assert.match(JSON.stringify(result.content), error);
    assert.equal(result.details?.sessionId, undefined);
    assert.deepEqual(await f.imports(), [], name);
  }
  assert.equal(f.faux.state.callCount, 0);
});
