import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The route keeps its records in the agent dir's web-push.json: a scratch one.
const scratch = await mkdtemp(join(tmpdir(), "pi-web-push-subscribe-route-"));
const agentDir = join(scratch, "agent");
const originalEnv = new Map(["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"].map((key) => [key, process.env[key]]));
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(async () => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(scratch, { recursive: true, force: true });
});

const route = await createJiti(import.meta.url, { alias: { "@": process.cwd() } }).import("./route.ts");

const SUBSCRIPTION = {
  endpoint: "https://push.example.com/browser-1",
  keys: { p256dh: "p256dh-1", auth: "auth-1" },
};

function request(body) {
  return route.POST(new Request("http://localhost/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

async function stored() {
  return JSON.parse(await readFile(join(agentDir, "web-push.json"), "utf8")).subscriptions;
}

const LEGACY = { ...SUBSCRIPTION, endpoint: "https://push.example.com/existing", locale: "en" };

test("registration upserts by endpoint without migrating stored subscriptions or applying preferences", async () => {
  await mkdir(agentDir, { recursive: true });
  const stateFile = join(agentDir, "web-push.json");
  const vapidKeys = { publicKey: "fixture-public", privateKey: "fixture-private" };
  await writeFile(stateFile, JSON.stringify({ vapidKeys, subscriptions: [LEGACY] }));

  const response = await request({ subscription: SUBSCRIPTION, locale: "zh-CN" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(await stored(), [LEGACY, { ...SUBSCRIPTION, locale: "zh-CN" }]);

  assert.equal((await request({ subscription: SUBSCRIPTION, locale: "en", turnComplete: false, needsInput: false })).status, 200);
  assert.deepEqual(await stored(), [LEGACY, { ...SUBSCRIPTION, locale: "en" }]);
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).vapidKeys, vapidKeys);
  assert.equal(route.DELETE, undefined);
});

test("invalid registration requests do not write subscription state", async () => {
  const before = await stored();
  for (const body of ["{", "null", { subscription: { ...SUBSCRIPTION, endpoint: "http://push.example.com/x" } }, { subscription: { endpoint: SUBSCRIPTION.endpoint } }]) {
    assert.equal((await request(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(await stored(), before);
});
