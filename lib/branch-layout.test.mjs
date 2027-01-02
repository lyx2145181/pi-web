import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { layoutBranches, timeline, branchWires, branchMenuPosition } = createJiti(import.meta.url)("./branch-layout.ts");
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

test("automatic junctions coexist with manual marks, count repeated forks and survive unmark", () => {
  const book = fixture();
  book.routes.push(route("again", "root", "c", []));
  const atCut = () => layout(book).rows.filter(row => row.key === "mark:c");
  assert.deepEqual(atCut().map(row => [row.forks, row.mark.name, row.automatic]), [[2, "Cut here", false]]);
  book.marks = book.marks.filter(mark => mark.entryId !== "c");
  assert.deepEqual(atCut().map(row => [row.forks, row.automatic]), [[2, true]]);
  book.routes.at(-1).hidden = true;
  assert.equal(atCut()[0].forks, 1);
});

test("promoting a nested trunk splits every shared ancestor without losing or duplicating nodes", () => {
  const book = { ...fixture(), trunk: "deep" };
  const original = layout(book);
  const map = new Map(original.rows.map((row) => [row.key, row]));
  assert.equal(map.size, original.rows.length);
  assert.deepEqual([map.get("shared:root").count, map.get("branch:root").count], [3, 1]);
  assert.deepEqual([map.get("shared:off").count, map.get("branch:off").count], [1, 2]);
  const rows = timeline(original.rows, book);
  assert.equal(rows.find(row => row.key === "branch:deep").depth, 0);
  assert.equal(new Set(rows.filter(row => row.route.id === "off").map(row => row.depth)).size, 1);
  assert.equal(rows.reduce((sum,row) => sum + row.count, 0), 10);
  assert.equal(layout({ ...book, trunk: "root" }).rows.some((row) => row.kind === "shared" || row.kind === "tail"), false);
});

test("hiding a continuation preserves the cut mark and promoted route while hiding later descendants", () => {
  const book = { ...fixture(), trunk: "off" };
  book.routes[0].hiddenTail = "c";
  const visible = layout(book);
  assert.equal(visible.hiddenCount, 2);
  assert.equal(visible.markCount, 5);
  assert.ok(keys(visible).includes("mark:c"));
  assert.ok(keys(visible).includes("branch:off"));
  assert.ok(!keys(visible).includes("branch:root"));
  assert.ok(!keys(visible).includes("mark:d"));
  const all = layout(book, { showHidden: true });
  assert.equal(all.markCount, 6);
  for (const key of ["branch:root", "branch:late", "mark:d"]) assert.equal(all.rows.find((row) => row.key === key).hiddenBy, "root");
});

test("search reveals folded matching paths without resetting the fold or including unrelated matches", () => {
  const book = fixture();
  const folded = new Set(["branch:root"]);
  assert.deepEqual(keys(layout(book, { folded })), ["branch:root"]);
  assert.deepEqual(keys(layout(book, { folded, query: " SYNC " })), ["branch:root", "mark:c", "branch:off", "mark:2"]);
  assert.deepEqual(keys(layout(book, { folded, query: "sync", showMarks: false })), []);
  assert.deepEqual(keys(layout(book, { folded })), ["branch:root"]);
});

test("chronology separates the fork from its creation and aggregates uninterrupted work", () => {
  const book = {
    ...fixture(), marks: [],
    routes: [
      route("root", null, null, ["a","b","c","d"], { startOrder: 0, turnOrders: [1,2,3,9] }),
      route("off", "root", "a", ["x","y"], { startOrder: 4, turnOrders: [5,11], switches: [{order:10, at:1}] }),
      route("empty", "root", "a", [], { startOrder: 6 }),
    ],
  };
  const render = () => timeline(layout(book).rows, book);
  const rows = render();
  assert.deepEqual(keys({rows}), ["branch:root","mark:a","run:b","branch:off","branch:empty","run:d","run:y"]);
  assert.deepEqual(rows.map(row => row.count), [0,1,2,1,0,1,1]);
  assert.deepEqual(rows.map(row => row.entryId), [undefined, "a", "c", "x", undefined, "d", "y"]);
  assert.equal(rows[1].forks, 2);
  assert.equal(rows[6].depth, rows[3].depth);
  const {paths, arrows, nodes} = branchWires(rows);
  assert.equal(arrows.length, 0);
  const off = paths.filter(p => p.id === "off");
  assert.equal(off.length, 2);
  assert.equal(rows[3].parentRow, 1);
  assert.match(off[0].d, /^M16 66 /);
  assert.match(off[1].d, /^M48 140 C.* L.* Q/);
  assert.equal(nodes[6].lane, 1);
  book.routes[1].handoffs = [{order:10.5, from:"root", at:1, entryId:"gift"}];
  assert.equal(branchWires(render()).arrows.length, 1);
  assert.equal(render().at(-1).handoff, "root");
  assert.equal(render().find(row => row.outgoing === "off")?.entryId, "gift");
  assert.equal(render().at(-1).entryId, "gift");
});

test("same-base siblings reuse a lane and share their historical junction, a stopped parent gets just a stub", () => {
  const book = { ...fixture(), marks: [], routes: [route("root", null, null, ["a"]),
    ...Array.from({length:30}, (_, i) => route(String(i), "root", "a", []))] };
  const rows = timeline(layout(book).rows, book);
  assert.equal(rows.length, 32);
  assert.equal(new Set(rows.map(row => row.depth)).size, 2);
  assert.ok(rows.slice(2).every(row => row.parentRow === 1));
  assert.equal(rows[1].forks, 30);
  assert.ok(branchWires(rows).paths.some(path => path.id === "root" && path.d.endsWith("v28")));
});

test("return paths bypass nested forks and reclaim only free inside lanes", () => {
  const history = ["root", "A", "root", "F", "root", "G", "child", "G", "root", "B", "nested", "root"];
  function graph(order) {
    const rows = history.concat(order).map(id => ({
      route: { id }, depth: id === "root" ? 0 : ["child", "nested"].includes(id) ? 2 : 1,
    }));
    return branchWires(rows);
  }
  const base = graph([]);
  assert.equal(base.depth, 2);
  for (const [order, lanes] of [
    [["A"], [1]], [["A","F","G"], [3,2,1]], [["G","F","A"], [1,1,1]],
    [["F","A","G"], [2,2,1]], [["G","A","F"], [1,2,1]],
  ]) {
    const { nodes, paths, depth } = graph(order);
    assert.deepEqual(nodes.slice(0, history.length), base.nodes);
    assert.equal(depth, 2 + order.length);
    assert.deepEqual(nodes.slice(history.length).map(n => n.lane), lanes);
    const returns = paths.filter(p => p.d.includes(" C"));
    assert.deepEqual(returns.map(p => p.id), order);
    for (const {d} of returns) {
      const [, outer, top, left, bottom] = / Q(\d+) (\d+) .* L(\d+) (\d+) Q/.exec(d).map(Number);
      assert.ok(outer > 80);
      assert.equal(outer - left, bottom - top);
      assert.equal(d.split(" L").length, 2);
    }
  }
});

test("a later round of returns preserves the previous round and avoids its nodes", () => {
  function draw(ids) {
    const book = { ...fixture(), marks: [], routes: [route("root", null, null, ["base"], { startOrder: 0, turnOrders: [1] })] };
    for (const id of new Set(ids)) {
      const orders = [...ids].flatMap((item,i) => id === item ? [i*2+3] : []);
      book.routes.push(route(id, "root", "base", orders.map(n => "turn"+n), { startOrder: orders[0]-1, turnOrders: orders }));
    }
    return branchWires(timeline(layout(book).rows, book));
  }
  const first = draw("ABAB");
  const next = draw("ABABA");
  assert.deepEqual(next.nodes.slice(0, first.nodes.length), first.nodes);
  assert.deepEqual(next.paths.filter(p => p.id === "root"), first.paths.filter(p => p.id === "root"));
  assert.deepEqual(next.paths.filter(p => p.id !== "root").slice(0, 4), first.paths.filter(p => p.id !== "root"));
  assert.equal(draw("AB".repeat(15)).depth, 3);
  const short = draw("ABAC".repeat(10)), long = draw("ABAC".repeat(20));
  assert.ok(short.depth <= 5 && long.depth === short.depth);
  assert.ok(long.height < short.height * 2.2);
  for (const ids of ["ABABA", "ABCXACBA", "ABCXBCXAB", "ABCXCACB", "ABCXABXC"]) {
    const {nodes, paths} = draw(ids);
    for (const {d} of paths.filter(p => p.d.includes(" C"))) {
      assert.match(d, / Q.* L.* Q/);
      const [, outer, start, bend] = / (\d+) (\d+) V(\d+) Q/.exec(d).map(Number);
      assert.ok(!nodes.some(n => 16 + n.lane*32 === outer && n.y >= start && n.y <= bend), d);
      const [, x, y, end] = / Q(\d+) \d+ \d+ (\d+) V(\d+)$/.exec(d).map(Number);
      assert.ok(!nodes.some(n => 16 + n.lane*32 === x && n.y >= y && n.y < end), d);
    }
  }
});

test("a parent returning from a displaced landing reconnects after its nested branch", () => {
  const book = { ...fixture(), marks: [], routes: [
    route("root", null, null, ["t1"], {startOrder: 0, turnOrders: [1]}),
    route("A", "root", "t1", ["t3","t8","t10"], {startOrder: 2, turnOrders: [3,8,10]}),
    route("B", "A", "t3", ["t5","t9"], {startOrder: 4, turnOrders: [5,9]}),
    route("C", "root", "t1", ["t7"], {startOrder: 6, turnOrders: [7]}),
  ] };
  const rows = timeline(layout(book).rows, book);
  const { nodes, paths } = branchWires(rows);
  for (const [i, row] of rows.entries()) {
    if (i === 0) continue;
    const {lane,y} = nodes[i];
    const wire = paths.find(p => p.id === row.route.id && p.d.endsWith(" V"+y));
    assert.ok(wire);
    const lastX = Number([...wire.d.matchAll(/(?:M|Q\d+ \d+ )(\d+) \d+/g)].at(-1)[1]);
    assert.equal(lastX, 16 + lane*32, wire.d);
  }
});

test("a late handoff between siblings avoids the intervening sibling and receiver's solid lane", () => {
  const book = { ...fixture(), marks: [], routes: [route("root", null, null, ["base"]),
    ...["A","B","C"].map((id, i) => route(id, "root", "base", [id+"1"], {startOrder: 3+i*2}))] };
  book.routes.at(-1).handoffs = [{ order: 10, from: "A", at: 1, entryId: "gift" }];
  const rows = timeline(layout(book).rows, book);
  const { arrows, nodes } = branchWires(rows);
  assert.equal(rows.at(-1).entryId, "gift");
  assert.equal(arrows.length, 1);
  assert.match(arrows[0], /^M48 100 C.* V.* C.* 48 220$/);
  const [, bypass] = / (\d+) \d+ V/.exec(arrows[0]).map(Number);
  assert.ok(bypass > 16 + nodes[3].lane*32 + 8);
  book.routes.at(-1).handoffs.push({ order: 11, from: "B", at: 1, entryId: "another" });
  const overlaps = branchWires(timeline(layout(book).rows, book)).arrows;
  assert.equal(new Set(overlaps.map(d => / (\d+) \d+ V/.exec(d)[1])).size, 2);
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

test("promoting a branch does not insert a continuation before the actual return", () => {
  const book = {
    current: "root", previous: "x", trunk: "x", marks: [],
    routes: [
      route("root", null, null, ["a", "b"], { startOrder: 0, turnOrders: [1, 7], switches: [{ order: 6, at: 1 }] }),
      route("x", "root", "a", ["c"], { startOrder: 2, turnOrders: [3] }),
    ],
  };
  const render = options => timeline(layout(book, options).rows, book);
  assert.deepEqual(render().map(row => [row.key, row.count]), [
    ["branch:root", 0], ["mark:a", 1], ["branch:x", 1], ["run:b", 1],
  ]);
  book.current = "x";
  book.routes[0].hiddenTail = "a";
  assert.deepEqual(render().map(row => row.kind), ["shared", "mark", "branch"]);
  assert.equal(render()[1].hiddenBy, null);
  assert.equal(render({ showHidden: true })[0].hiddenBy, "root");
  assert.equal(render({ folded: new Set(["branch:root"]) })[0].kind, "shared");
});

test("old switch records only move the current indicator, never the timeline", () => {
  const book = { ...fixture(), marks: [], routes: [
    route("root", null, null, ["a"], { startOrder: 0, turnOrders: [1], switches: [{ order: 3, at: 1 }, { order: 5, at: 1 }] }),
    route("off", "root", "a", [], { startOrder: 2, switches: [{ order: 4, at: 0 }] }),
  ] };
  const rows = timeline(layout(book).rows, book);
  assert.deepEqual(keys({ rows }), ["branch:root", "mark:a", "branch:off"]);
  book.current = "root";
  assert.deepEqual(timeline(layout(book).rows, book), rows);
  assert.equal(branchWires(rows).arrows.length, 0);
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
