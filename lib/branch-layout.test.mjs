import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { layoutBranches, branchWires, branchMenuPosition } = createJiti(import.meta.url)("./branch-layout.ts");
const route = (id, parentId, forkId, turns, extra) => ({
  id, parentId, forkId, name: id.toUpperCase(), turns, tipId: turns.at(-1) ?? id, star: false, hidden: false, ...extra,
});
const fixture = () => ({
  routes: [route("root", null, null, ["a", "b", "c", "d"]), route("off", "root", "c", ["1", "2", "3"]),
    route("late", "root", "d", ["l"]), route("early", "root", "b", ["e"]), route("deep", "off", "1", ["x"])],
  current: "off", previous: "root", trunk: "root",
  marks: [{ entryId: "a", routeId: "root", name: "Product goal" }, { entryId: "c", routeId: "root", name: "Cut here" },
    { entryId: "d", routeId: "root", name: "Returns" }, { entryId: "2", routeId: "off", name: "Sync" }],
});
const layout = (book, options) => layoutBranches(book, {
  query: "", showMarks: true, showHidden: false, folded: new Set(), label: ({ mark, route }) => mark?.name ?? route.name, ...options,
});
const keys = ({ rows }) => rows.map(({ key }) => key);

test("turn-order puts a save point before the branch it anchors and highlights only the active prefix", () => {
  const { rows } = layout(fixture());
  const map = new Map(rows.map((row) => [row.key, row]));
  assert.equal(map.get("branch:off").parent, "mark:c");
  assert.equal(map.get("branch:off").depth, 1);
  assert.equal(map.get("mark:2").parent, "branch:off");
  assert.deepEqual(rows.filter((row) => row.onPath).map((row) => row.key), ["branch:root", "mark:a", "mark:c", "branch:off", "mark:2"]);
  assert.ok(rows.findIndex((row) => row.key === "mark:c") < rows.findIndex((row) => row.key === "branch:off"));
});

test("promoting a nested trunk splits every shared ancestor without losing or duplicating nodes", () => {
  const book = { ...fixture(), trunk: "deep" };
  const original = layout(book);
  const map = new Map(original.rows.map((row) => [row.key, row]));
  assert.equal(map.size, original.rows.length);
  assert.deepEqual([map.get("shared:root").count, map.get("branch:root").count], [3, 1]);
  assert.deepEqual([map.get("shared:off").count, map.get("branch:off").count], [1, 2]);
  assert.equal(map.get("shared:off").depth, 0);
  assert.equal(map.get("branch:deep").depth, 0);
  assert.equal(map.get("branch:late").parent, "mark:d");
  assert.equal(map.get("branch:root").onPath, false);
  assert.equal(map.get("branch:off").onPath, true);
  assert.equal(map.get("branch:deep").onPath, false);
  assert.equal(layout({ ...book, trunk: "root" }).rows.some((row) => row.kind === "shared" || row.kind === "tail"), false);
});

test("hiding a continuation preserves the cut mark and promoted route while hiding later descendants", () => {
  const book = { ...fixture(), trunk: "off" };
  book.routes[0].hiddenTail = "c";
  const visible = layout(book);
  assert.equal(visible.hiddenCount, 2);
  assert.equal(visible.markCount, 3);
  assert.ok(keys(visible).includes("mark:c"));
  assert.ok(keys(visible).includes("branch:off"));
  assert.ok(!keys(visible).includes("branch:root"));
  assert.ok(!keys(visible).includes("mark:d"));
  const all = layout(book, { showHidden: true });
  assert.equal(all.markCount, 4);
  for (const key of ["branch:root", "branch:late", "mark:d"]) assert.equal(all.rows.find((row) => row.key === key).hiddenBy, "root");
});

test("search reveals folded matching paths without resetting the fold or including unrelated matches", () => {
  const book = fixture();
  const folded = new Set(["branch:root"]);
  assert.deepEqual(keys(layout(book, { folded })), ["branch:root"]);
  assert.deepEqual(keys(layout(book, { folded, query: " SYNC " })), ["branch:root", "branch:off", "mark:2"]);
  assert.deepEqual(keys(layout(book, { folded, query: "sync", showMarks: false })), []);
  assert.deepEqual(keys(layout(book, { folded })), ["branch:root"]);
});

test("SVG uses different compact geometry but preserves the same curved and vertical links", () => {
  const { rows } = layout(fixture(), { query: "sync" });
  assert.deepEqual(branchWires(rows, false), { normal: "", active: "M14 15V39Q14 45 20 45H41M41 45V75" });
  assert.deepEqual(branchWires(rows, true), { normal: "", active: "M14 21V57Q14 63 20 63H33M33 63V105" });
});

test("native labels follow exact turn ownership and search independently of private save points", () => {
  const book = { ...fixture(), trunk: "off", labels: { a: "Shared label", c: "At the cut", d: "Tail label", 2: "Offline label" } };
  const map = new Map(layout(book).rows.map((row) => [row.key, row.entryLabels]));
  assert.deepEqual(map.get("shared:root"), ["Shared label", "At the cut"]);
  assert.deepEqual(map.get("branch:root"), ["Tail label"]);
  assert.deepEqual(map.get("branch:off"), ["Offline label"]);
  assert.equal(map.get("mark:a"), undefined);
  assert.deepEqual(keys(layout(book, { query: "tail label", showMarks: false })), ["shared:root", "branch:root"]);
  book.routes[0].hiddenTail = "c";
  assert.deepEqual(keys(layout(book, { query: "tail label" })), []);
  assert.deepEqual(keys(layout(book, { query: "tail label", showHidden: true })), ["shared:root", "branch:root"]);
});

test("menu stays within a narrow visual viewport and opens above a low anchor", () => {
  const viewport = { left: 24, top: 45, width: 250, height: 300 };
  assert.deepEqual(branchMenuPosition({ top: 62, bottom: 92, right: 50 }, { width: 190, height: 130 }, viewport), { left: 29, top: 95 });
  assert.deepEqual(branchMenuPosition({ top: 280, bottom: 310, right: 290 }, { width: 190, height: 130 }, viewport), { left: 79, top: 147 });
  assert.deepEqual(branchMenuPosition({ top: 172, bottom: 204, right: 290 }, { width: 240, height: 290 }, viewport), { left: 29, top: 50 });
});

test("the trunk can split before the first completed turn", () => {
  const book = { ...fixture(), trunk: "off" };
  book.routes[1].forkId = null;
  const { rows } = layout(book);
  assert.equal(rows.find((row) => row.kind === "shared").count, 0);
  assert.equal(rows.find((row) => row.kind === "tail").count, 4);
  assert.equal(rows.find((row) => row.key === "branch:off").depth, 0);
});
