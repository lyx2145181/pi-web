import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Keep the whole file on private, fake state: no real HOME, agent dir, API
// keys or network catalog fetches.
const root = await mkdtemp(join(tmpdir(), "pi-key-route-"));
const home = join(root, "home");
const agentDir = join(root, "agent");
await mkdir(home, { recursive: true });
await mkdir(agentDir, { recursive: true });
const keepEnv = new Set([
  "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SHELL", "USER", "LOGNAME", "PWD",
  "SystemRoot", "ComSpec", "PATHEXT",
]);
for (const name of Object.keys(process.env)) {
  if (!keepEnv.has(name) && !name.startsWith("NODE_")) delete process.env[name];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";

after(() => rm(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./[provider]/route.ts");
const { invalidateModelRuntimeWithExtensions } = await jiti.import("../../../../lib/model-runtime.ts");
const { invalidateModelsCache } = await jiti.import("../../../../lib/models-cache.ts");
const { PI_DEFAULT_MODEL_PER_PROVIDER } = await jiti.import("../../../../lib/provider-default-model.ts");

async function resetAgent() {
  await rm(agentDir, { recursive: true, force: true });
  await mkdir(agentDir, { recursive: true });
  invalidateModelRuntimeWithExtensions();
  invalidateModelsCache();
}

function saveKey(provider, apiKey) {
  return POST(new Request(`http://localhost/api/auth/api-key/${provider}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  }), { params: Promise.resolve({ provider }) });
}

test("saving an API key seeds the default model for a first model", async () => {
  await resetAgent();
  const modelId = PI_DEFAULT_MODEL_PER_PROVIDER.deepseek;
  const response = await saveKey("deepseek", "fake-deepseek-key");
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { success: true, defaultModel: { provider: "deepseek", modelId } });
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")), {
    deepseek: { type: "api_key", key: "fake-deepseek-key" },
  });
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")), {
    defaultProvider: "deepseek",
    defaultModel: modelId,
  });
});

test("saving an API key keeps an existing default model preference", async () => {
  await resetAgent();
  const explicit = JSON.stringify({ defaultProvider: "offline", defaultModel: "mine" }, null, 2);
  await writeFile(join(agentDir, "settings.json"), explicit);
  const response = await saveKey("deepseek", "fake-deepseek-key");
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { success: true });
  assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), explicit);
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")), {
    deepseek: { type: "api_key", key: "fake-deepseek-key" },
  });
});

const mockSource = `
exports.getModelRuntimeWithExtensions = async () => {
  const state = globalThis.__piApiKeyRouteMock;
  state.calls.push("runtime");
  state.runtimeReads += 1;
  if (state.runtimeReads === 1) return state.runtime;
  if (state.secondRuntime === "hang") return new Promise(() => {});
  throw new Error("second runtime read failed");
};
exports.hasAvailableModel = async (runtime) => {
  const state = globalThis.__piApiKeyRouteMock;
  state.calls.push("check");
  state.checkedRuntime = runtime;
  return state.hadModel;
};
exports.storeProviderCredential = async (provider, credential) => {
  const state = globalThis.__piApiKeyRouteMock;
  state.calls.push("store");
  state.stored = { provider, credential };
};
exports.saveProviderDefaultAfterAuth = async (runtime, provider, hadModel) => {
  const state = globalThis.__piApiKeyRouteMock;
  state.calls.push("default");
  state.defaultRuntime = runtime;
  state.defaultArgs = { provider, hadModel };
  return state.defaultModel;
};
exports.removeStoredCredentialIfType = async () => ({ status: "removed" });
`;

async function loadMockedRoute({ secondRuntime = "throw" } = {}) {
  const dir = await mkdtemp(join(root, "mock-"));
  const mock = join(dir, "mock.cjs");
  await writeFile(mock, mockSource);
  const runtime = {
    getProvider: () => ({
      auth: {
        apiKey: {
          login: async ({ prompt }) => ({
            type: "api_key",
            key: await prompt({ type: "secret", message: "API key" }),
          }),
        },
      },
    }),
  };
  const state = {
    runtime,
    runtimeReads: 0,
    secondRuntime,
    hadModel: false,
    defaultModel: { provider: "test", modelId: "seeded" },
    calls: [],
  };
  globalThis.__piApiKeyRouteMock = state;
  const mockJiti = createJiti(import.meta.url, {
    alias: {
      "@/lib/model-runtime": mock,
      "@/lib/provider-credential-store": mock,
      "@/lib/provider-default-model": mock,
      "@": process.cwd(),
    },
    interopDefault: true,
    moduleCache: false,
  });
  const { POST: mockedPost } = await mockJiti.import("./[provider]/route.ts");
  return { POST: mockedPost, state, dir };
}

function mockRequest(provider, apiKey) {
  return new Request(`http://localhost/api/auth/api-key/${provider}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });
}

test("a failing post-save runtime read leaves the stored key and seeded default successful", async (t) => {
  const { POST: mockedPost, state, dir } = await loadMockedRoute({ secondRuntime: "throw" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const response = await mockedPost(
    mockRequest("test", "fake-key"),
    { params: Promise.resolve({ provider: "test" }) },
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { success: true, defaultModel: state.defaultModel });
  assert.equal(state.runtimeReads, 1);
  assert.equal(state.checkedRuntime, state.runtime);
  assert.equal(state.defaultRuntime, state.runtime);
  assert.deepEqual(state.defaultArgs, { provider: "test", hadModel: false });
  assert.deepEqual(state.stored, {
    provider: "test",
    credential: { type: "api_key", key: "fake-key" },
  });
  assert.deepEqual(state.calls, ["runtime", "check", "store", "default"]);
});

test("a hanging post-save runtime read cannot hold the save response", async (t) => {
  const { POST: mockedPost, state, dir } = await loadMockedRoute({ secondRuntime: "hang" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pending = Symbol("pending");
  let timer;
  let response;
  try {
    response = await Promise.race([
      mockedPost(mockRequest("test", "fake-key"), { params: Promise.resolve({ provider: "test" }) }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(pending), 1_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  assert.notEqual(response, pending, "the save response waited on a post-save runtime read");
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { success: true, defaultModel: state.defaultModel });
  assert.equal(state.runtimeReads, 1);
  assert.equal(state.defaultRuntime, state.runtime);
  assert.deepEqual(state.calls, ["runtime", "check", "store", "default"]);
});
