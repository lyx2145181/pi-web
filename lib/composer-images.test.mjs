import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { processDraftImageFiles } = await jiti.import("./composer-images.ts");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function imageFile(name) {
  return { name, type: "image/png", size: 4 };
}

function draftState(attached = []) {
  return { attached, appends: 0 };
}

function stubRevokeObjectURL(t) {
  const original = URL.revokeObjectURL;
  const revoked = [];
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  t.after(() => { URL.revokeObjectURL = original; });
  return revoked;
}

test("a draft switch drops a late image, revokes its URL, and leaves the other draft's pending count alone", async (t) => {
  const revoked = stubRevokeObjectURL(t);
  const draftA = { pending: 0 };
  const draftB = { pending: 0 };
  const stateA = draftState();
  const stateB = draftState([{ data: "old", mimeType: "image/png", previewUrl: "blob:old" }]);
  let currentDraft = draftA;

  const run = (draft, state, reader, previewUrl) => processDraftImageFiles({
    files: [imageFile("shot.png")],
    compact: false,
    draft,
    attachedImages: () => state.attached,
    isCurrentDraft: (candidate) => candidate === currentDraft,
    appendImages: (images) => {
      state.appends += 1;
      state.attached = [...state.attached, ...images];
    },
    read: () => reader.promise,
    createPreviewUrl: () => previewUrl,
  });

  const readA = deferred();
  const pendingA = run(draftA, stateA, readA, "blob:a");
  assert.equal(draftA.pending, 1);

  currentDraft = draftB;
  const readB = deferred();
  const pendingB = run(draftB, stateB, readB, "blob:b");
  assert.equal(draftA.pending, 1);
  assert.equal(draftB.pending, 1);

  readA.resolve({ data: "QQ==", mimeType: "image/png" });
  await pendingA;
  assert.equal(stateA.appends, 0);
  assert.equal(stateA.attached.length, 0);
  assert.equal(stateB.appends, 0);
  assert.equal(stateB.attached.length, 1, "the stale image must not enter draft B");
  assert.equal(stateB.attached[0].previewUrl, "blob:old");
  assert.deepEqual(revoked, ["blob:a"]);
  assert.equal(draftA.pending, 0);
  assert.equal(draftB.pending, 1, "draft B still has its own pending read");

  readB.resolve({ data: "Qg==", mimeType: "image/png" });
  await pendingB;
  assert.equal(stateB.appends, 1);
  assert.deepEqual(stateB.attached.map((image) => image.previewUrl), ["blob:old", "blob:b"]);
  assert.equal(draftB.pending, 0);
  assert.deepEqual(revoked, ["blob:a"]);
});

test("a read that settles after the draft is gone is discarded and its URL revoked", async (t) => {
  const revoked = stubRevokeObjectURL(t);
  const draft = { pending: 0 };
  const state = draftState();
  const reader = deferred();

  const read = processDraftImageFiles({
    files: [imageFile("shot.png")],
    compact: false,
    draft,
    attachedImages: () => state.attached,
    isCurrentDraft: () => false,
    appendImages: (images) => {
      state.appends += 1;
      state.attached = [...state.attached, ...images];
    },
    read: () => reader.promise,
    createPreviewUrl: () => "blob:gone",
  });

  reader.resolve({ data: "QQ==", mimeType: "image/png" });
  await read;
  assert.equal(state.appends, 0);
  assert.equal(state.attached.length, 0);
  assert.deepEqual(revoked, ["blob:gone"]);
  assert.equal(draft.pending, 0);
});

test("a failed sibling read revokes previews already created and releases pending", async (t) => {
  const revoked = stubRevokeObjectURL(t);
  const draft = { pending: 0 };
  const state = draftState();
  const first = deferred();
  const second = deferred();

  const read = processDraftImageFiles({
    files: [imageFile("one.png"), imageFile("two.png")],
    compact: false,
    draft,
    attachedImages: () => state.attached,
    isCurrentDraft: () => true,
    appendImages: (images) => {
      state.appends += 1;
      state.attached = [...state.attached, ...images];
    },
    read: (file) => (file.name === "one.png" ? first.promise : second.promise),
    createPreviewUrl: (file) => `blob:${file.name}`,
  });

  first.resolve({ data: "QQ==", mimeType: "image/png" });
  second.reject(new Error("bad image"));
  await assert.rejects(read, /bad image/);
  assert.equal(state.appends, 0);
  assert.equal(state.attached.length, 0);
  assert.deepEqual(revoked, ["blob:one.png"]);
  assert.equal(draft.pending, 0);
});
