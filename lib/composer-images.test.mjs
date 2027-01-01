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

test("late reads cannot append, allocate previews, report failures, or clear a new draft's pending state", async () => {
  const draftA = { pending: 0 };
  const draftB = { pending: 0 };
  const stateA = draftState();
  const stateB = draftState([{ data: "old", mimeType: "image/png", previewUrl: "blob:old" }]);
  let currentDraft = draftA;
  const progress = [];
  const previews = [];
  const readA = deferred();
  const readB = deferred();

  const run = (draft, state, files, read) => processDraftImageFiles({
    files: files.map(imageFile),
    compact: false,
    draft,
    attachedImages: () => state.attached,
    isCurrentDraft: (candidate) => candidate === currentDraft,
    appendImages: (images) => {
      state.appends += 1;
      state.attached = [...state.attached, ...images];
    },
    onProgress: (pending, failed) => progress.push([draft, pending, failed]),
    read,
    createPreviewUrl: (file) => {
      previews.push(file.name);
      return `blob:${file.name}`;
    },
  });

  const pendingA = run(draftA, stateA, ["a.png", "bad.png"], (file) => (
    file.name === "bad.png" ? Promise.reject(new Error("unreadable")) : readA.promise
  ));
  currentDraft = draftB;
  const pendingB = run(draftB, stateB, ["b.png"], () => readB.promise);
  assert.equal(draftA.pending, 2);
  assert.equal(draftB.pending, 1);

  readA.resolve({ data: "QQ==", mimeType: "image/png" });
  await pendingA;
  assert.equal(draftA.pending, 0);
  assert.equal(draftB.pending, 1);
  assert.equal(stateA.appends, 0);
  assert.equal(stateB.appends, 0);
  assert.deepEqual(previews, []);
  assert.deepEqual(progress, [[draftA, 2, undefined], [draftB, 1, undefined]]);

  readB.resolve({ data: "Qg==", mimeType: "image/png" });
  await pendingB;
  assert.equal(stateB.appends, 1);
  assert.deepEqual(stateB.attached.map((image) => image.previewUrl), ["blob:old", "blob:b.png"]);
  assert.equal(draftB.pending, 0);
  assert.deepEqual(previews, ["b.png"]);
  assert.deepEqual(progress.at(-1), [draftB, 0, []]);
});

test("a failed sibling is named, the good preview is retained, and pending is released", async () => {
  const draft = { pending: 0 };
  const first = deferred();
  const second = deferred();
  const progress = [];
  const attached = [];

  const read = processDraftImageFiles({
    files: [imageFile("one.png"), imageFile("two.png")],
    compact: false,
    draft,
    attachedImages: () => attached,
    isCurrentDraft: () => true,
    appendImages: (images) => attached.push(...images),
    onProgress: (pending, failed) => progress.push([pending, failed]),
    read: (file) => (file.name === "one.png" ? first.promise : second.promise),
    createPreviewUrl: (file) => `blob:${file.name}`,
  });

  first.resolve({ data: "QQ==", mimeType: "image/png" });
  second.reject(new Error("bad image"));
  await read;
  assert.equal(draft.pending, 0);
  assert.deepEqual(progress, [[2, undefined], [0, ["two.png"]]]);
  assert.deepEqual(attached, [{ data: "QQ==", mimeType: "image/png", previewUrl: "blob:one.png" }]);
});
