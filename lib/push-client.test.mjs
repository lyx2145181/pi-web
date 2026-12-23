import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const script = new vm.Script(ts.transpileModule(readFileSync(new URL("./push-client.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText);

function fixture({ permission, existing = true, offline = false }) {
  const requests = [];
  const subscribeOptions = [];
  const subscription = { endpoint: "https://push.example.invalid/fixture", keys: { p256dh: "fixture", auth: "fixture" } };
  const registration = { pushManager: {
    getSubscription: async () => existing ? { toJSON: () => subscription } : null,
    subscribe: async (options) => {
      subscribeOptions.push(options);
      return { toJSON: () => subscription };
    },
  } };
  const exports = {};
  const Notification = { permission };
  script.runInNewContext({
    exports, Notification, atob,
    navigator: { serviceWorker: { ready: Promise.resolve(registration) } },
    window: { PushManager: {}, Notification },
    fetch: async (url, options) => {
      requests.push([url, options?.method, options?.body && JSON.parse(options.body)]);
      if (offline) throw new TypeError("offline fixture");
      return { ok: true, json: async () => ({ publicKey: "AQ" }) };
    },
  });
  return { ...exports, requests, subscribeOptions, subscription, Notification, goOnline: () => { offline = false; } };
}

test("does not contact registration endpoints before browser permission", async () => {
  for (const permission of ["default", "denied"]) {
    const f = fixture({ permission });
    assert.equal(await f.setupPushSubscription("en"), false);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.subscribeOptions, []);
  }
});

test("an authorized existing subscription survives offline and registers on the next online trigger", async () => {
  const f = fixture({ permission: "granted", offline: true });
  assert.equal(await f.setupPushSubscription("en"), false);
  f.goOnline();
  assert.equal(await f.setupPushSubscription("en"), true);
  assert.equal(await f.setupPushSubscription("en"), true);
  assert.deepEqual(f.requests, [
    ["/api/push/config", undefined, undefined],
    ["/api/push/config", undefined, undefined],
    ["/api/push/subscribe", "POST", { subscription: f.subscription, locale: "en" }],
  ]);
  assert.deepEqual(f.subscribeOptions, []);
});

test("after granting permission, a new registration requests visible push", async () => {
  const f = fixture({ permission: "default", existing: false });
  assert.equal(await f.setupPushSubscription("en"), false);
  f.Notification.permission = "granted";
  assert.equal(await f.setupPushSubscription("en"), true);
  assert.equal(f.subscribeOptions.length, 1);
  assert.equal(f.subscribeOptions[0].userVisibleOnly, true);
  assert.equal(f.requests.at(-1)[1], "POST");
});
