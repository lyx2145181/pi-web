import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("a stored API key succeeds without another shared runtime refresh", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-key-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mock = join(dir, "mock.cjs");
  await writeFile(mock, `
    exports.calls = [];
    exports.getModelRuntimeWithExtensions = async () => {
      exports.calls.push("refresh");
      if (exports.calls.includes("store")) throw Error("refresh failed");
      return {
        getAvailable: async () => { throw Error("key save must not check model availability"); },
        getProvider: () => ({ auth: { apiKey: { login: async () => ({}) } } }),
      };
    };
    exports.storeProviderCredential = async () => { exports.calls.push("store"); };
    exports.hasAvailableModel = async () => { exports.calls.push("check-default"); return false; };
    exports.saveProviderDefaultAfterAuth = async () => { exports.calls.push("write-default"); };
  `);
  const jiti = createJiti(import.meta.url, { alias: {
    "@/lib/model-runtime": mock,
    "@/lib/provider-credential-store": mock,
    "@/lib/provider-default-model": mock,
    "@": process.cwd(),
  } });
  const { POST } = await jiti.import("./[provider]/route.ts");
  const response = await POST(new Request("http://localhost", {
    method: "POST", body: JSON.stringify({ apiKey: "fake" }),
  }), { params: Promise.resolve({ provider: "test" }) });
  assert.deepEqual(jiti(mock).calls, ["refresh", "store"]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
});
