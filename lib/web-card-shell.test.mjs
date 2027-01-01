import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseWebCardFrameMessage, webCardShellHtml } from "./web-card-shell.ts";

test("a floating card can decline dismissal without disturbing its binary channel", { timeout: 2000 }, async (t) => {
  const sent = [];
  const listeners = new Map();
  let card;
  let connection;
  const { promise: started, resolve: ready } = Promise.withResolvers();
  const parent = {
    postMessage(data, _, ports = []) {
      sent.push({ data, ports });
      if (data.type === "pi-web-card:ready" || data.type === "pi-web-card:error") ready();
    },
  };
  const draft = "unsaved text";
  const dismissals = [];
  const shell = webCardShellHtml().match(/<script>([\s\S]*?)<\/script>/)[1];
  // Substitute only the browser's blob module loader; run the generated shell
  // and use real MessagePorts for its separate binary and dismissal protocols.
  runInNewContext(shell.replace("import(url)", "loadModule(url)"), {
    parent,
    window: { addEventListener(type, listener) { listeners.set(type, listener); } },
    document: {
      getElementById: () => ({ getBoundingClientRect: () => ({ height: 100 }) }),
      documentElement: { style: {} },
    },
    MessageChannel,
    Blob,
    URL: { createObjectURL: () => "blob:card", revokeObjectURL() {} },
    loadModule: async () => ({
      default(snapshot) {
        card = snapshot;
        connection = card.connect();
        return {
          requestDismiss(reason) {
            dismissals.push([reason, draft]);
          },
        };
      },
    }),
  });
  const post = (data, source = parent) => listeners.get("message")({ data, source });
  post({ type: "pi-web-card:init", code: "unused by stub", card: { waiting: true } });
  await started;
  const readyMessage = sent.at(-1).data;
  assert.deepEqual(parseWebCardFrameMessage(readyMessage), { type: "pi-web-card:ready", handlesDismiss: true });
  const channel = sent.find(({ data }) => data.type === "pi-web-card:connect");
  assert.deepEqual(parseWebCardFrameMessage(channel.data), { type: "pi-web-card:connect" });
  const [port] = channel.ports;
  t.after(() => { connection.close(); port.close(); });

  post({ type: "pi-web-card:dismiss", reason: "close" }, {});
  post({ type: "pi-web-card:dismiss", reason: "outside" });
  assert.deepEqual(dismissals, [["outside", draft]]);
  assert.equal(sent.some(({ data }) => data.type === "pi-web-card:answer"), false);
  const delivered = once(port, "message");
  assert.equal(connection.send(new Uint8Array([7, 8])), true);
  assert.deepEqual([...new Uint8Array((await delivered)[0])], [7, 8]);

  post({ type: "pi-web-card:dismiss", reason: "close" });
  post({ type: "pi-web-card:dismiss", reason: "escape" });
  assert.equal(sent.some(({ data }) => data.type === "pi-web-card:answer"), false);
  assert.deepEqual(dismissals, [["outside", draft], ["close", draft], ["escape", draft]]);
  assert.equal(card.cancel(), true, "the card, not the host's intent, settles the request");
  assert.deepEqual(parseWebCardFrameMessage(sent.at(-1).data), { type: "pi-web-card:answer", cancelled: true });
  post({ type: "pi-web-card:dismiss", reason: "close" });
  assert.equal(dismissals.length, 3);
  assert.equal(card.connect(), null);
});
