import { hiddenBy, trunkFork, type BranchBook, type BranchMark, type BranchRoute } from "./branch-routes";

export interface BranchLayoutRow {
  key: string;
  route: BranchRoute;
  mark?: BranchMark;
  entryLabels?: string[];
  kind: "shared" | "branch" | "tail" | "mark";
  depth: number;
  parentRow?: number;
  outgoing?: string;
  forks?: number;
  automatic?: boolean;
  handoff?: string;
  /** Exact transcript target; never a cursor or a branch metadata entry. */
  entryId?: string;
  resumed?: boolean;
  hiddenBy: string | null;
  count: number;
  expandable: boolean;
  expanded: boolean;
}

type Node = Omit<BranchLayoutRow, "depth" | "expandable" | "expanded"> & {
  children: Node[];
};

export function layoutBranches(book: BranchBook, options: {
  showMarks: boolean;
  showHidden: boolean;
  query: string;
  folded: ReadonlySet<string>;
  label: (row: Pick<BranchLayoutRow, "kind" | "mark" | "route">) => string;
}) {
  const routes = new Map(book.routes.map((route) => [route.id, route]));
  const children = new Map<string | null, BranchRoute[]>();
  const marks = new Map<string, BranchMark[]>();
  const forks = new Map<string, number>();
  const hidden = new Map(book.routes.map((route) => [route.id, hiddenBy(book, route.id)]));
  const hiddenMarks = new Map(book.marks.map((mark) => [mark.entryId, hiddenBy(book, mark.routeId, mark.entryId)]));
  const visibleMarks = book.marks.filter((mark) => options.showHidden || !hiddenMarks.get(mark.entryId));
  for (const route of book.routes) {
    const parent = route.parentId;
    if (route.forkId && (options.showHidden || !hidden.get(route.id))) {
      forks.set(route.forkId, (forks.get(route.forkId) ?? 0) + 1);
    }
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(route);
  }
  const points = new Map(visibleMarks.map(mark => [mark.entryId, mark]));
  for (const route of book.routes) {
    for (const entryId of route.turns) {
      if (forks.has(entryId) && !points.has(entryId)) points.set(entryId, { entryId, routeId: route.id, name: "" });
    }
  }
  for (const mark of points.values()) {
    if (!options.showMarks && !forks.has(mark.entryId)) continue;
    if (!marks.has(mark.routeId)) marks.set(mark.routeId, []);
    marks.get(mark.routeId)!.push(mark);
  }

  const preferred = new Map<string, string>();
  for (let route = routes.get(book.trunk); route?.parentId != null; route = routes.get(route.parentId)) {
    preferred.set(route.parentId, route.id);
  }
  function node(route: BranchRoute, tail = false): Node {
    const id = route.id;
    const next = preferred.get(id);
    const cutId = next ? trunkFork(book, id) : null;
    const split = next != null;
    const shared = split && !tail;
    const indices = new Map(route.turns.map((entryId, index) => [entryId, index]));
    const index = (entryId: string | null) => entryId == null ? -1 : (indices.get(entryId) ?? (entryId === route.tipId ? route.turns.length - 1 : -1));
    const cut = index(cutId);
    const includes = (at: number) => tail ? at > cut : !shared || at <= cut;
    const points = new Map<number, { marks: BranchMark[]; branches: BranchRoute[] }>();
    function point(at: number) {
      let value = points.get(at);
      if (!value) { value = { marks: [], branches: [] }; points.set(at, value); }
      return value;
    }
    for (const mark of marks.get(id) ?? []) {
      const at = index(mark.entryId);
      if (includes(at)) point(at).marks.push(mark);
    }
    for (const child of children.get(id) ?? []) {
      const at = index(child.forkId);
      if ((!split || child.id !== next) && includes(at) && (options.showHidden || !hidden.get(child.id))) point(at).branches.push(child);
    }
    if (shared) point(cut);
    const descendants: Node[] = [];
    for (const [at, point] of [...points].sort(([a], [b]) => a - b)) {
      for (const mark of point.marks) {
        descendants.push({ key: `mark:${mark.entryId}`, route, mark,
          automatic: !mark.name, forks: forks.get(mark.entryId), kind: "mark",
          children: [], hiddenBy: shared ? null : hidden.get(id) ?? null, count: 1 });
      }
      for (const child of point.branches) descendants.push(node(child));
      if (shared && at === cut) {
        if (options.showHidden || !hidden.get(id)) descendants.push(node(route, true));
        const continuation = routes.get(next);
        if (continuation && (options.showHidden || !hidden.get(next) || preferred.has(next))) {
          descendants.push(node(continuation));
        }
      }
    }
    // Labels belong to the exact turn range represented by the row, not to a save point.
    const labels = book.labels;
    const entryLabels = labels ? (route.labelPositions ?? route.turns.map((entryId, at) => ({ entryId, at }))).flatMap(({ entryId, at }) => {
      const label = labels[entryId];
      return includes(at) && label ? [label] : [];
    }) : [];
    return { key: `${shared ? "shared" : "branch"}:${id}`, route, kind: shared ? "shared" : tail ? "tail" : "branch",
      ...(entryLabels.length ? { entryLabels } : {}),
      hiddenBy: shared ? null : (hidden.get(id) ?? null), children: descendants,
      count: shared ? cut + 1 : tail ? route.turns.length - cut - 1 : route.turns.length };
  }

  const query = options.query.trim().toLowerCase();
  function matches(n: Node): boolean {
    if (!query) return true;
    const matching = new Set(n.children.filter(matches));
    // A filtered child still branches at the historical answer, not at the
    // beginning of its parent. Keep that junction even for a name-only hit.
    const cuts = new Set([...matching].map(child => child.route.forkId));
    n.children = n.children.filter(child => matching.has(child) || (child.mark && cuts.has(child.mark.entryId)));
    return (n.mark && !options.showMarks ? n.route.name : options.label(n)).toLowerCase().includes(query) ||
      !!n.entryLabels?.some((label) => label.toLowerCase().includes(query)) || n.children.length > 0;
  }
  const rows: BranchLayoutRow[] = [];
  function flatten(n: Node) {
    const { children, ...row } = n;
    const expandable = children.length > 0;
    const expanded = expandable && (!!query || !options.folded.has(row.kind === "shared" ? "branch:" + row.route.id : row.key));
    rows.push({ ...row, depth: 0, expandable, expanded });
    if (expanded) children.forEach(flatten);
  }
  for (const route of children.get(null) ?? []) {
    if (!options.showHidden && hidden.get(route.id) && !preferred.has(route.id)) continue;
    const root = node(route);
    if (matches(root)) flatten(root);
  }
  return { rows, hiddenCount: [...hidden.values()].filter(Boolean).length, markCount: points.size };
}

// Visibility, folds and label ownership follow the ancestry above. Only the
// visible segments participate in chronology; a fork can be much older than
// the entry which actually created the new route.
export function timeline(visible: BranchLayoutRow[], book: BranchBook) {
  const points = new Map(visible.flatMap(row => row.mark ? [[row.mark.entryId, row] as const] : []));
  const events: { order: number; row: BranchLayoutRow; turn?: boolean }[] = [];
  const byRoute = new Map<string, BranchLayoutRow[]>();
  for (const row of visible) {
    if (row.mark) continue;
    if (!byRoute.has(row.route.id)) byRoute.set(row.route.id, []);
    byRoute.get(row.route.id)!.push(row);
  }
  let fallback = 0;
  for (const route of book.routes) {
    const segments = byRoute.get(route.id);
    if (!segments) continue;
    const start = route.startOrder ?? fallback;
    fallback += route.turns.length + 2;
    // A promoted trunk splits visibility, not history. Keep one route header
    // at its actual creation; only logged work can extend it past the cut.
    const header = segments[0];
    const tail = segments.find(row => row.kind === "tail");
    const folded = header.expandable && !header.expanded;
    const sharedOnly = header.kind === "shared" && !tail && (!folded || !!hiddenBy(book, route.id));
    events.push({ order: start, row: {
      ...header, key: "branch:" + route.id, kind: sharedOnly ? "shared" : "branch",
      entryLabels: segments.flatMap(row => row.entryLabels ?? []),
      hiddenBy: tail?.hiddenBy ?? header.hiddenBy,
      count: folded ? (sharedOnly ? header.count : route.turns.length) : 0,
      entryId: folded ? route.turns[(sharedOnly ? header.count : route.turns.length) - 1] : undefined,
    } });
    if (folded) continue;
    for (const row of segments) {
      const first = row.kind === "tail" ? route.turns.length - row.count : 0;
      const end = first + row.count;
      const orderAt = (i: number) => route.turnOrders?.[i] ?? start + i + 1;
      const activity = (key: string): BranchLayoutRow => ({
        key, route, hiddenBy: row.hiddenBy, kind: row.kind === "shared" ? "shared" : "branch", count: 0, resumed: true,
        depth: 0, expandable: false, expanded: false,
      });
      for (let i = first; i < end; i++) {
        const id = route.turns[i];
        const point = points.get(id);
        events.push({ order: orderAt(i), row: { ...(point ?? activity("run:" + id)), entryId: id }, turn: !point });
      }
      const includes = (at: number) => at >= first && (row.kind !== "shared" || at < end);
      for (const gift of route.handoffs ?? []) {
        if (!includes(gift.at) || !byRoute.get(gift.from)?.some(source => source.kind !== "shared")) continue;
        events.push({ order: gift.order, row: { ...activity("handoff:" + gift.order), handoff: gift.from, entryId: gift.entryId } });
      }
    }
  }

  events.sort((a, b) => a.order - b.order);
  const rows: BranchLayoutRow[] = [];
  for (const { row, turn } of events) {
    const prev = rows.at(-1);
    if (turn && prev?.route === row.route && !prev.mark) {
      prev.count++;
      // A visible handoff is an event in its own right, not the reply after it.
      if (!prev.handoff || !prev.entryId) prev.entryId = row.entryId;
      continue;
    }
    if (row.handoff && prev?.route.id === row.handoff && !prev.hiddenBy && !row.hiddenBy) {
      rows.push({ key: "sent:" + row.key, route: prev.route, outgoing: row.route.id, entryId: row.entryId, kind: "branch",
        hiddenBy: null, depth: 0, count: 0, resumed: true, expandable: false, expanded: false });
    }
    rows.push({ ...row, depth: 0, count: turn ? 1 : row.count });
  }
  // Depth describes ancestry, not identity. Delayed forks travel between
  // tracks, so even many siblings sharing a base can use the same lane.
  const anchors = new Map<string, number>();
  const headers = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    const { id, parentId, forkId } = row.route;
    const first = headers.get(id);
    if (first !== undefined) {
      row.depth = rows[first].depth;
    } else {
      const parent = (forkId ? anchors.get(forkId) : undefined) ?? (parentId ? headers.get(parentId) : undefined);
      row.parentRow = parent;
      row.depth = id === book.trunk ? 0 : parent === undefined ? 1 : rows[parent].depth + 1;
      headers.set(id, i);
    }
    if (row.mark) anchors.set(row.mark.entryId, i);
  }
  return rows;
}

// A group consists of consecutive returns from *before* its first row.
// Returning again starts a new group: its paths must not move prior arrivals.
function routeReturns(rows: readonly BranchLayoutRow[]) {
  const previous = new Map<string, number>();
  const nodes = rows.map((row, i) => {
    const before = previous.get(row.route.id);
    previous.set(row.route.id, i);
    return { lane: row.depth, y: 0, gap: 0, before, from: undefined as number | undefined, outer: 0, group: i };
  });
  const occupiedUntil: number[] = [];
  for (let i = 0; i < nodes.length;) {
    const group: { from: number; to: number }[] = [];
    const first = i;
    while (i < nodes.length) {
      const from = nodes[i].before;
      if (from === undefined || from >= first) break;
      // A previously displaced parent also needs a bend back, even
      // when all intervening activities belong to deeper children.
      let interrupted = nodes[from].lane !== nodes[i].lane;
      for (let j = from + 1; !interrupted && j < i; j++) {
        interrupted = nodes[j].lane <= nodes[i].lane;
      }
      if (!interrupted) break;
      nodes[i].from = from;
      group.push({ from, to: i++ });
    }
    if (!group.length) { i++; continue; }
    // Later departures run inside. A route can reuse an inner landing
    // only after its owner has arrived. Reserve the whole bend at its
    // entrance, not along the already returned rows.
    group.sort((a,b) => b.from - a.from);
    let outer = 0;
    const release = new Map<number, number>();
    for (const [index, { from, to }] of group.entries()) {
      const node = nodes[to];
      for (let j = 0; j < index; j++) {
        const inner = group[j].to;
        if (inner <= to) continue;
        // An inner route waiting for a vacant landing still occupies its
        // outside lane, not its eventual destination (e.g. A B D C).
        const occupied = (release.get(inner) ?? -1) >= to ? nodes[inner].outer : nodes[inner].lane;
        node.lane = Math.max(node.lane, occupied + 1);
      }
      for (let j = 0; j < index; j++) {
        const inner = group[j].to;
        if (inner < to && nodes[inner].lane >= node.lane) release.set(to, Math.max(release.get(to) ?? -1, inner));
      }
      outer = Math.max(outer, nodes[from].lane, node.lane);
      for (let j = from + 1; j < first; j++) outer = Math.max(outer, nodes[j].lane);
      // A staggered interval can leave free tracks inside another bend.
      while (occupiedUntil[outer + 1] > from) outer++;
      node.group = first;
      node.outer = ++outer;
      occupiedUntil[outer] = to;
    }
  }
  return nodes;
}

export function branchWires(rows: readonly BranchLayoutRow[]) {
  const nodes = routeReturns(rows);
  const paths: { id: string; d: string }[] = [];
  const arrows: string[] = [];
  const last = new Map<string, number>();
  const forks = new Set<number>();
  const buses = new Map<number, number>();
  const busStarts: number[] = [];
  const busSpans = new Map<number, { from: number; to: number }[]>();
  const transferEnds: number[] = [];
  // Children of one answer share a stem. Allocate half-lanes backwards
  // from the last child to avoid merging unrelated historical forks.
  for (let i = rows.length - 1; i >= 0; i--) {
    const p = rows[i].parentRow;
    if (p === undefined || i === p + 1 || buses.has(p)) continue;
    let slot = rows[p].depth;
    while (busStarts[slot] < i) slot++;
    busStarts[slot] = p;
    if (!busSpans.has(slot)) busSpans.set(slot, []);
    busSpans.get(slot)!.push({ from: p, to: i });
    buses.set(p, slot + .5);
  }
  const x = (lane: number) => 16 + lane * 32;
  const point = (i: number) => `${x(nodes[i].lane)} ${nodes[i].y}`;
  let groupTop = 0;
  let height = 0;
  let depth = 0;
  for (let i = 0; i < rows.length; i++) {
    const node = nodes[i];
    const row = rows[i];
    const id = row.route.id;
    const before = last.get(id);
    if (node.from !== undefined) {
      if (node.group === i) groupTop = height - 4;
      depth = Math.max(depth, node.outer);
      const start = nodes[node.from];
      const a = x(node.lane), b = x(node.outer);
      // All slopes are parallel. Delay only enough to clear earlier
      // arrivals on the same lane or further out, including mixed depths.
      let top = Math.max(start.y + 44, groupTop + (node.outer - 1) * 5);
      for (let j = node.group; j < i; j++) {
        const prior = nodes[j];
        if (prior.outer < node.outer && prior.lane >= node.lane) top = Math.max(top, prior.y + 16 - (b - x(prior.lane)));
      }
      const bottom = top + b - a;
      node.gap = Math.max(0, bottom + 14 - (height + 20));
      const leave = `M${point(node.from)} C${x(start.lane)} ${start.y+22} ${b} ${start.y+12} ${b} ${start.y+34}`;
      const bend = `V${top-7} Q${b} ${top} ${b-7} ${top+7} L${a+7} ${bottom-7} Q${a} ${bottom} ${a} ${bottom+7}`;
      paths.push({ id, d: `${leave} ${bend} V${height+node.gap+20}` });
    } else if (before !== undefined) {
      paths.push({ id, d: `M${point(before)} V${height+20}` });
    }
    depth = Math.max(depth, node.lane);
    node.y = height + node.gap + 20;
    height = node.y + 20;
    const a = x(node.lane);
    if (row.parentRow !== undefined) {
      const p = nodes[row.parentRow];
      forks.add(row.parentRow);
      const b = x(p.lane), v = p.y + 15;
      const bus = buses.get(row.parentRow);
      const stem = bus === undefined ? a : x(bus);
      const r = Math.sign(stem-b)*5;
      let d = `M${b} ${v-9} Q${b} ${v} ${b+r} ${v} H${stem-r} Q${stem} ${v} ${stem} ${v+6}`;
      if (bus !== undefined) {
        depth = Math.max(depth, Math.ceil(bus));
        const w = node.y-13, s = Math.sign(a-stem)*5;
        d += ` V${w-6} Q${stem} ${w} ${stem+s} ${w} H${a-s} Q${a} ${w} ${a} ${w+5}`;
      }
      paths.push({ id, d: d + ` V${node.y}` });
    }
    const source = row.handoff ? last.get(row.handoff) : undefined;
    if (source !== undefined && !rows[source].hiddenBy && !row.hiddenBy) {
      const origin = nodes[source];
      const b = x(origin.lane);
      if (source + 1 === i && a !== b) {
        arrows.push(`M${point(source)} C${b} ${origin.y+24} ${a} ${node.y-24} ${a} ${node.y}`);
      } else {
        // A reused lane can contain unrelated siblings. Carry delayed
        // transfers around the intervening nodes, not down their centres.
        let lane = node.lane;
        for (let j = source; j < i; j++) lane = Math.max(lane, nodes[j].lane);
        while (transferEnds[lane] > source || busSpans.get(lane)?.some(span => span.from < i && span.to > source)) lane++;
        transferEnds[lane] = i;
        const side = x(lane + .5);
        depth = Math.max(depth, lane + 1);
        const r = Math.min(18, (node.y - origin.y) / 3);
        arrows.push(`M${point(source)} C${b} ${origin.y+r} ${side} ${origin.y+6} ${side} ${origin.y+r} V${node.y-r} C${side} ${node.y-6} ${a} ${node.y-r} ${a} ${node.y}`);
      }
    }
    last.set(id, i);
  }
  for (const i of forks) {
    const id = rows[i].route.id;
    if (last.get(id) === i) paths.push({ id, d: `M${point(i)}v28` });
  }
  return { nodes, depth, height, paths, arrows };
}

export function branchMenuPosition(
  anchor: { top: number; right: number; bottom: number },
  menu: { width: number; height: number },
  viewport: { left: number; top: number; width: number; height: number },
) {
  const inset = 5;
  const gap = 3;
  const right = viewport.left + viewport.width - inset;
  const bottom = viewport.top + viewport.height - inset;
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - menu.height;
  const roomBelow = bottom - below;
  const roomAbove = anchor.top - gap - viewport.top - inset;
  const preferred = menu.height <= roomBelow || roomBelow >= roomAbove ? below : above;
  return {
    left: Math.max(viewport.left + inset, Math.min(anchor.right - menu.width, right - menu.width)),
    top: Math.max(viewport.top + inset, Math.min(preferred, bottom - menu.height)),
  };
}
