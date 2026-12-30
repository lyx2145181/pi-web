import { hiddenBy, trunkFork, type BranchBook, type BranchMark, type BranchRoute } from "./branch-routes";

export interface BranchLayoutRow {
  key: string;
  route: BranchRoute;
  mark?: BranchMark;
  entryLabels?: string[];
  kind: "shared" | "branch" | "tail" | "mark";
  depth: number;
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
  const lanes = new Map<string, number>();
  const byRoute = new Map<string, BranchLayoutRow[]>();
  for (const row of visible) {
    if (row.mark) continue;
    if (!byRoute.has(row.route.id)) byRoute.set(row.route.id, []);
    byRoute.get(row.route.id)!.push(row);
  }
  if (byRoute.has(book.trunk)) lanes.set(book.trunk, 0);
  let fallback = 0;
  for (const route of book.routes) {
    const segments = byRoute.get(route.id);
    if (!segments) continue;
    if (!lanes.has(route.id)) lanes.set(route.id, lanes.size);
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
    rows.push({ ...row, depth: lanes.get(row.route.id)!, count: turn ? 1 : row.count });
  }
  return rows;
}

export function branchWires(rows: readonly BranchLayoutRow[], selected: string) {
  const last = new Map<string, number>();
  const anchors = new Map<string, number>();
  const forks = new Set<number>();
  const paths: { lane: number; d: string; active: boolean; faint: boolean }[] = [];
  const arrows: string[] = [];
  // SVG units: 24 per track, 40 per row. CSS scales the whole graph, not
  // individual offsets, to keep junctions aligned on narrow panels.
  const x = (i: number) => 14 + rows[i].depth * 24;
  const y = (i: number) => i * 40 + 20;
  function line(i: number, d: string, faint = false) {
    paths.push({ lane: rows[i].depth, d, active: rows[i].route.id === selected, faint });
  }
  for (const [i,row] of rows.entries()) {
    const { id, forkId, parentId } = row.route;
    const before = last.get(id);
    if (before !== undefined) {
      line(i, `M${x(i)} ${y(before)}V${y(i)}`, i > before + 1);
    } else if (parentId) {
      const p = forkId ? anchors.get(forkId) : undefined;
      const parent = p ?? anchors.get("branch:" + parentId);
      if (parent !== undefined) {
        forks.add(parent);
        const a = x(parent), b = x(i), v = y(parent) + 16, r = Math.sign(b-a)*7;
        line(i, `M${a} ${v-7}Q${a} ${v} ${a+r} ${v}H${b-r}Q${b} ${v} ${b} ${v+7}V${y(i)}`);
      }
    }
    const source = row.handoff ? last.get(row.handoff) : undefined;
    if (source !== undefined && !rows[source].hiddenBy && !row.hiddenBy) {
      const a = x(source), b = x(i), v = y(i), dir = Math.sign(a-b);
      arrows.push(`M${a} ${y(source)}C${a} ${v-15} ${b+dir*16} ${v-15} ${b+dir*6} ${v-5}m0 -7v7h${dir*7}`);
    }
    if (!last.has(id)) anchors.set("branch:" + id, i);
    last.set(id, i);
    if (row.mark) anchors.set(row.mark.entryId, i);
  }
  for (const i of forks) {
    if (last.get(rows[i].route.id) === i) line(i, `M${x(i)} ${y(i)}v28`);
  }
  return { paths: paths.sort((a, b) => Number(a.active)-Number(b.active)), arrows };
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
