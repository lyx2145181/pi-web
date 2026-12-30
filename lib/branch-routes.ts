import type { SessionEntry } from "./types";

/** Display routes are a projection, never a replacement for pi's parent links.
 * Each explicit fork owns its creation entry even before it has any messages.
 * A selection appends a cursor on the destination: pi reopens the last append. */
export const BRANCH_ENTRY = "pi-web:branch:v1";
export interface BranchRoute {
  id: string;
  name: string;
  parentId: string | null;
  forkId: string | null;
  tipId: string;
  turns: string[];
  /** Zero-based positions in the full session entry log. */
  startOrder?: number;
  turnOrders?: number[];
  /** Explicit arrivals; at counts completed answers on this route before the entry. */
  handoffs?: { order: number; from: string; at: number }[];
  switches?: { order: number; at: number }[];
  star: boolean;
  hidden: boolean;
  hiddenTail?: string;
  /** Labelled entries and the number of completed answers preceding each. */
  labelPositions?: { entryId: string; at: number }[];
  named?: boolean;
}
export interface BranchMark { entryId: string; routeId: string; name: string }
export interface BranchBook {
  routes: BranchRoute[];
  current: string;
  previous: string | null;
  trunk: string;
  marks: BranchMark[];
  labels?: Record<string, string>;
  /** Keep pi's native tree for older histories with editor-only leaves. */
  nativeNavigation?: boolean;
}
export type BranchAction =
  | { kind: "create"; entryId?: string }
  | { kind: "switch" | "trunk"; id: string }
  | { kind: "rename"; id: string; name: string }
  | { kind: "star" | "hide"; id: string; value: boolean; after?: string }
  | { kind: "mark"; entryId: string; name: string | null };
export interface BranchControls {
  book: BranchBook;
  locked: boolean;
  changing?: boolean;
  act: (action: BranchAction) => Promise<boolean>;
  locate: (entryId: string) => void;
  suggest: (id: string) => Promise<string>;
}

function route(book: BranchBook, id: string) {
  return book.routes.find(r => r.id === id);
}

export function trunkFork(book: BranchBook, id: string): string | null {
  for (let r = route(book, book.trunk); r?.parentId; r = route(book, r.parentId)) {
    if (r.parentId === id) return r.forkId;
  }
  return null;
}

export function hiddenBy(book: BranchBook, id: string, entryId?: string): string | null {
  let hidden = null;
  for (let r = route(book, id); r; r = r.parentId ? route(book, r.parentId) : undefined) {
    if (r.hidden || (r.hiddenTail && r.hiddenTail === trunkFork(book, r.id) &&
      (!entryId || r.turns.indexOf(entryId) > r.turns.indexOf(r.hiddenTail)))) hidden = r.id;
    entryId = r.forkId ?? undefined;
  }
  return hidden;
}

export function canHide(book: BranchBook, id: string) {
  if (id === book.current || id === book.trunk) return false;
  const cut = trunkFork(book, id);
  // If a trunk continues through an empty route there is no tail to hide.
  if (!cut && book.routes.some(r => r.parentId === id)) {
    for (let r = route(book, book.trunk); r?.parentId; r = route(book, r.parentId)) {
      if (r.parentId === id) return false;
    }
  }
  for (let child = route(book, book.current); child?.parentId; child = route(book, child.parentId)) {
    if (child.parentId !== id) continue;
    const turns = route(book, id)!.turns;
    return !!cut && !!child.forkId && turns.indexOf(child.forkId) <= turns.indexOf(cut);
  }
  return true;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function validName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && name.length <= 160 && !/[\r\n]/.test(name);
}

function owner(book: BranchBook, entryId: string) {
  return book.routes.find(r => r.turns.includes(entryId));
}

export function prepareBranchAction(book: BranchBook, action: unknown): { targetId: string | null; data: {kind: string; [key: string]: unknown} } {
  if (!object(action)) throw new Error("Missing branch action");
  const { kind, id, entryId, name, value } = action;
  const r = typeof id === "string" ? route(book, id) : undefined;
  const from = book.current;
  const here = route(book, from)!;
  if (kind === "create" && entryId === undefined) {
    return { targetId: null, data: { kind, from } };
  }
  if ((kind === "create" || kind === "mark") && typeof entryId === "string") {
    const source = owner(book, entryId);
    if (source && !hiddenBy(book, source.id, entryId)) {
      if (kind === "create") return { targetId: entryId, data: { kind, from } };
      if (validName(name) || name === null) return { targetId: null, data: { kind, entryId, name: name?.trim() ?? null } };
    }
  }
  if (r) {
    if (kind === "switch" && r !== here && !hiddenBy(book, r.id)) {
      return { targetId: r.tipId, data: { kind, from } };
    }
    if (kind === "trunk" && (!r.parentId || !hiddenBy(book, r.id))) return { targetId: null, data: { kind, id } };
    if (kind === "rename" && validName(name)) return { targetId: null, data: { kind, id, name: name.trim() } };
    if (kind === "star" && typeof value === "boolean") return { targetId: null, data: { kind, id, value } };
    if (kind === "hide" && typeof value === "boolean" && (!value || canHide(book, r.id))) {
      return { targetId: null, data: { kind, id, value, after: trunkFork(book, r.id) } };
    }
  }
  throw new Error("Branch or saved point unavailable");
}

type Entry = SessionEntry;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => object(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

function answer(entry: Entry) {
  if (entry.type !== "message") return false;
  const m = entry.message;
  return m?.role === "assistant" && m.stopReason !== "toolUse" && m.stopReason !== "error" && m.stopReason !== "aborted"
    && !!messageText(m.content).trim();
}

export function branchTurns(entries: readonly Entry[], r: BranchRoute) {
  const ids = new Set(r.turns);
  const turns: { user: string; assistant: string }[] = [];
  const byId = new Map(entries.map(e => [e.id, e]));
  for (let e = byId.get(r.tipId), assistant = ""; e && e.id !== r.forkId; e = byId.get(e.parentId!)) {
    if (e.id === r.id && e.type === "custom") break;
    if (e.type !== "message") continue;
    if (ids.has(e.id) && e.message.role === "assistant") assistant = messageText(e.message.content);
    if (assistant && e.message?.role === "user") {
      turns.push({ user: messageText(e.message.content), assistant });
      assistant = "";
    }
  }
  return turns.reverse();
}

export function buildBranchBook(entries: readonly Entry[], leafId: string | null, labels?: Record<string, string>): BranchBook | undefined {
  if (!leafId) return;
  // Navigation-hook entries are part of the explicit fork, not a native
  // edit followed by another fork. Keep the cursor ID as the draft key.
  const starts = new Map<string, string>();
  for (const e of entries) {
    if (e.type === "custom" && e.customType === BRANCH_ENTRY && object(e.data)
      && e.data.kind === "create" && typeof e.data.startId === "string") starts.set(e.data.startId, e.id);
  }
  type ProjectedRoute = BranchRoute & { turnOrders: number[] };
  const owners = new Map<string, ProjectedRoute>();
  const routes = new Map<string, ProjectedRoute>();
  const marks = new Map<string, BranchMark>();
  const hiddenCuts = new Set<string>();
  let previous: string | null = null;
  let trunk = "root";
  let hasAnswer = false;
  let managed = false;
  const lastAnswer = new Map<string, string | null>();
  for (const [order, e] of entries.entries()) {
    const parent = e.parentId ? owners.get(e.parentId) : undefined;
    const event = e.type === "custom" && e.customType === BRANCH_ENTRY && object(e.data) ? e.data : undefined;
    let r = parent;
    // A native edit also forks: its first off-tip entry supplies a stable id.
    const start = starts.get(e.id);
    if (!r || r.tipId !== e.parentId || start || (event?.kind === "create" && r.id !== e.id)) {
      const id = routes.size ? start ?? e.id : "root";
      r = {
        id, parentId: parent?.id ?? (routes.size ? "root" : null),
        forkId: e.parentId ? lastAnswer.get(e.parentId) ?? null : null, tipId: e.id, turns: [],
        startOrder: order, turnOrders: [],
        name: routes.size ? "新分支 " + routes.size : "原讨论", star: false, hidden: false,
      };
      routes.set(id, r);
    }
    owners.set(e.id, r);
    r.tipId = e.id;
    const at = r.turns.length;
    if (labels?.[e.id]) (r.labelPositions ??= []).push({ entryId: e.id, at });
    if (e.type === "custom_message" && e.customType === "session-chat" && object(e.details)) {
      const from = e.details.fromBranchId;
      if (typeof from === "string" && from !== r.id && routes.has(from)) {
        (r.handoffs ??= []).push({ order, from, at });
      }
    }
    if (answer(e)) {
      r.turns.push(e.id);
      r.turnOrders.push(order);
      hasAnswer = true;
    }
    lastAnswer.set(e.id, r.turns.at(-1) ?? null);
    if (!event) continue;
    managed = true;
    const target = typeof event.id === "string" ? routes.get(event.id) : undefined;
    switch (event.kind) {
      case "switch":
      case "create":
        previous = typeof event.from === "string" && routes.has(event.from) ? event.from : null;
        if (event.kind === "switch" && previous !== null && previous !== r.id) {
          (r.switches ??= []).push({ order, at });
        }
        break;
      case "trunk":
        if (target) {
          trunk = target.id;
          // Each answer belongs to one route. Remember the exact cut across
          // redraws, unless restoring it would hide the active conversation.
          const view = { routes: [...routes.values()], trunk, current: r.id, previous, marks: [] };
          for (const item of routes.values()) delete item.hiddenTail;
          for (let child: BranchRoute | undefined = target; child?.parentId; child = routes.get(child.parentId)) {
            const cut = child.forkId;
            if (!cut || !hiddenCuts.has(cut)) continue;
            if (canHide(view, child.parentId)) routes.get(child.parentId)!.hiddenTail = cut;
            else hiddenCuts.delete(cut);
          }
        }
        break;
      case "rename":
        if (target && validName(event.name)) {
          target.name = event.name;
          target.named = true;
        }
        break;
      case "star":
        if (target) target.star = event.value === true;
        break;
      case "hide":
        if (target && typeof event.after === "string") {
          if (event.value) hiddenCuts.add(event.after);
          else hiddenCuts.delete(event.after);
          target.hiddenTail = event.value ? event.after : undefined;
        } else if (target) target.hidden = event.value === true;
        break;
      case "mark":
        if (typeof event.entryId === "string") {
          const source = owners.get(event.entryId);
          if (event.name === null) marks.delete(event.entryId);
          else if (source?.turns.includes(event.entryId) && validName(event.name)) {
            marks.set(event.entryId, { entryId: event.entryId, routeId: source.id, name: event.name });
          }
        }
    }
  }
  const current = owners.get(leafId);
  if (!current || !hasAnswer) return;
  const list = [...routes.values()];
  const nativeNavigation = !managed && list.length > 1 && list.some(r => !r.turns.length);
  return { routes: list, current: current.id, previous, trunk, marks: [...marks.values()], nativeNavigation };
}
