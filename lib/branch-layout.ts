import { hiddenBy, trunkFork, type BranchBook, type BranchMark, type BranchRoute } from "./branch-routes";

export interface BranchLayoutRow {
  key: string;
  route: BranchRoute;
  mark?: BranchMark;
  entryLabels?: string[];
  kind: "shared" | "branch" | "tail" | "mark";
  depth: number;
  parent: string | null;
  onPath: boolean;
  hiddenBy: string | null;
  count: number;
  expandable: boolean;
  expanded: boolean;
}

type Node = Omit<BranchLayoutRow, "depth" | "parent" | "expandable" | "expanded"> & {
  children: Node[];
  inline?: boolean;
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
  const hidden = new Map(book.routes.map((route) => [route.id, hiddenBy(book, route.id)]));
  const hiddenMarks = new Map(book.marks.map((mark) => [mark.entryId, hiddenBy(book, mark.routeId, mark.entryId)]));
  const visibleMarks = book.marks.filter((mark) => options.showHidden || !hiddenMarks.get(mark.entryId));
  for (const route of book.routes) {
    const parent = route.parentId;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(route);
  }
  for (const mark of options.showMarks ? visibleMarks : []) {
    if (!marks.has(mark.routeId)) marks.set(mark.routeId, []);
    marks.get(mark.routeId)!.push(mark);
  }

  const preferred = new Map<string, string>();
  const activeEnd = new Map<string, string | null>();
  for (let route = routes.get(book.trunk); route?.parentId != null; route = routes.get(route.parentId)) {
    preferred.set(route.parentId, route.id);
  }
  for (let route = routes.get(book.current), end: string | null = null; route; route = routes.get(route.parentId ?? "")) {
    activeEnd.set(route.id, end);
    end = route.forkId;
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
    const end = activeEnd.get(id);
    const until = end === undefined ? -Infinity : id === book.current ? Infinity : index(end);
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
        descendants.push({ key: `mark:${mark.entryId}`, route, mark, kind: "mark", onPath: at <= until,
          children: [], inline: true, hiddenBy: hiddenMarks.get(mark.entryId) ?? null, count: 0 });
      }
      for (const child of point.branches) descendants.push(node(child));
      if (shared && at === cut) {
        if (options.showHidden || !hidden.get(id)) descendants.push(node(route, true));
        const continuation = routes.get(next);
        if (continuation && (options.showHidden || !hidden.get(next) || preferred.has(next))) {
          descendants.push({ ...node(continuation), inline: true });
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
      onPath: until !== -Infinity && (!tail || until > cut), hiddenBy: shared ? null : (hidden.get(id) ?? null), children: descendants,
      count: shared ? cut + 1 : tail ? route.turns.length - cut - 1 : route.turns.length };
  }

  const query = options.query.trim().toLowerCase();
  function matches(n: Node): boolean {
    n.children = n.children.filter(matches);
    return !query || options.label(n).toLowerCase().includes(query) ||
      !!n.entryLabels?.some((label) => label.toLowerCase().includes(query)) || n.children.length > 0;
  }
  const rows: BranchLayoutRow[] = [];
  function flatten(n: Node, parent: string | null, parentDepth: number) {
    const { children, inline, ...row } = n;
    const depth = parentDepth + (inline ? 0 : 1);
    const expandable = children.length > 0;
    const expanded = expandable && (!!query || !options.folded.has(row.key));
    rows.push({ ...row, parent, depth, expandable, expanded });
    if (!expanded) return;
    let anchor = n.key;
    for (const child of children) {
      flatten(child, anchor, depth);
      if (child.inline) anchor = child.key;
    }
  }
  for (const route of children.get(null) ?? []) {
    if (!options.showHidden && hidden.get(route.id) && !preferred.has(route.id)) continue;
    const root = node(route);
    if (matches(root)) flatten(root, null, -1);
  }
  return { rows, hiddenCount: [...hidden.values()].filter(Boolean).length, markCount: visibleMarks.length };
}

/** Geometry shares the CSS row height, indent and marker center. */
export function branchWires(rows: readonly BranchLayoutRow[], compact: boolean) {
  const step = compact ? 19 : 27;
  const height = compact ? 42 : 30;
  const positions = new Map<string, [number, number]>();
  const paths = { normal: "", active: "" };
  for (const [i, row] of rows.entries()) {
    const x = 14 + row.depth * step;
    const y = (i + 0.5) * height;
    positions.set(row.key, [x, y]);
    const parent = row.parent == null ? undefined : positions.get(row.parent);
    if (!parent) continue;
    const [px, py] = parent;
    paths[row.onPath ? "active" : "normal"] += px === x
      ? `M${px} ${py}V${y}`
      : `M${px} ${py}V${y - 6}Q${px} ${y} ${px + 6} ${y}H${x}`;
  }
  return paths;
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
