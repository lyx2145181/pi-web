import type { SessionTreeNode } from "./types";

/** The user and assistant messages a read of the history's end holds (the session routes' own default). */
export const HISTORY_PAGE_SIZE = 50;
export const CHAT_SCROLL_TAIL_TOLERANCE = 8;
export const CHAT_SCROLL_REATTACH_TOLERANCE = 96;

export function captureScrollDistance(scrollHeight: number, scrollTop: number): number {
  return scrollHeight - scrollTop;
}

export function restoreScrollTop(scrollHeight: number, savedDistance: number): number {
  return Math.max(0, scrollHeight - savedDistance);
}

/** A stretch of steps inside a running turn, whose rows are one level down (`components/TranscriptRows.tsx`). */
export const TRANSCRIPT_STEPS_CLASS = "transcript-steps";

/**
 * The transcript's rows in order, those inside a stretch of steps with the rest.
 * With `viewportTop`, a stretch that ends above the view is left out: measuring
 * a row inside one that is skipped off screen lays the whole stretch out.
 */
function* transcriptRowElements(rows: Element, viewportTop = -Infinity): Generator<HTMLElement> {
  for (const row of Array.from(rows.children) as HTMLElement[]) {
    if (!row.classList.contains(TRANSCRIPT_STEPS_CLASS)) yield row;
    else if (viewportTop === -Infinity || row.getBoundingClientRect().bottom > viewportTop + 1) yield* Array.from(row.children) as HTMLElement[];
  }
}

/** The row of an entry, if it is on the page and not folded into its turn. */
export function transcriptEntryRow(rows: Element, entryId: string): HTMLElement | undefined {
  for (const row of transcriptRowElements(rows)) {
    if (row.dataset.entryId === entryId) return row;
  }
  return undefined;
}

/** The entry rows and where they are, down to the first below the view's top: what a scroll position is read from. */
export function transcriptScrollCandidates(rows: Element, viewportTop: number): { entryId: string; top: number; bottom: number }[] {
  const candidates = [];
  for (const row of transcriptRowElements(rows, viewportTop)) {
    const { entryId } = row.dataset;
    if (!entryId) continue;
    const { top, bottom } = row.getBoundingClientRect();
    candidates.push({ entryId, top, bottom });
    if (top > viewportTop) break;
  }
  return candidates;
}

/**
 * Where the reader is while rows are about to land above them: the entry row at
 * the top of the view, named by its entry id rather than its DOM node, and its
 * offset from the view's top. A page that lands brings the turn's missing anchor
 * and merges a leading segment into it, so React rebuilds that segment's DOM
 * row; the entry id finds the row wherever it is. A reader at the tail (rows
 * keep landing below them) falls back to the distance from the bottom, and so
 * does a view with no entry row in it.
 */
export interface ScrollAnchor {
  entryId: string | null;
  offset: number;
  distance: number;
}

/** The reader's place in the transcript, to put back once rows land above it. */
export function captureScrollAnchor(container: ScrollContainer, rows: Element): ScrollAnchor {
  const { scrollTop, clientHeight, scrollHeight } = container;
  const distance = captureScrollDistance(scrollHeight, scrollTop);
  const fromTheBottom = { entryId: null, offset: 0, distance };
  if (isScrollAtTail(scrollTop, clientHeight, scrollHeight)) return fromTheBottom;
  const viewportTop = container.getBoundingClientRect().top;
  for (const row of transcriptRowElements(rows, viewportTop)) {
    const rect = row.getBoundingClientRect();
    if (rect.top >= viewportTop + clientHeight) break;
    if (rect.bottom <= viewportTop + 1) continue;
    const { entryId } = row.dataset;
    if (entryId) return { entryId, offset: rect.top - viewportTop, distance };
  }
  return fromTheBottom;
}

/** Puts the reader back where they were: their entry row, else by the distance from the bottom. */
export function restoreScrollAnchor(container: ScrollContainer, rows: Element, anchor: ScrollAnchor): void {
  const row = anchor.entryId ? transcriptEntryRow(rows, anchor.entryId) : undefined;
  if (row) {
    container.scrollTop = Math.max(
      0,
      row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - anchor.offset,
    );
    return;
  }
  container.scrollTop = restoreScrollTop(container.scrollHeight, anchor.distance);
}

export function isScrollAtTail(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  return scrollTop + clientHeight >= scrollHeight - tolerance;
}

export function getLiveFollowAttached(
  wasAttached: boolean,
  previousScrollTop: number,
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  reattachTolerance = CHAT_SCROLL_REATTACH_TOLERANCE,
): boolean {
  if (isScrollAtTail(scrollTop, clientHeight, scrollHeight)) return true;
  if (scrollTop < previousScrollTop) return false;
  if (
    !wasAttached
    && scrollTop > previousScrollTop
    && isScrollAtTail(scrollTop, clientHeight, scrollHeight, reattachTolerance)
  ) return true;
  return wasAttached;
}

export function shouldShowScrollToLatest(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  if (scrollHeight <= clientHeight) return false;
  return !isScrollAtTail(scrollTop, clientHeight, scrollHeight, tolerance);
}

export function getPromptAnchorSpacerHeight(
  targetTop: number,
  contentEnd: number,
  clientHeight: number,
): number {
  const clampedTargetTop = Math.max(0, targetTop);
  if (clampedTargetTop === 0) return 0;

  return Math.max(0, Math.ceil(
    clampedTargetTop + clientHeight - Math.max(0, contentEnd),
  ));
}

/** A stretch of the active branch: its messages, their entry ids, and what is above it. */
export interface HistoryWindow {
  messages: readonly unknown[];
  entryIds: readonly string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  turnsBefore: number;
}

/**
 * A new read of the branch, starting where the loaded history starts: a reader
 * up there keeps their place, with nothing gone or added above them. What is
 * above an entry never changes, so the loaded part stands as it is. A read that
 * shares no entry with it (another branch, more new messages than one read
 * holds) stays as it came.
 */
export function fromLoadedStart<W extends HistoryWindow>(read: W, loaded: Pick<W, keyof HistoryWindow>): W {
  const above = loaded.entryIds.indexOf(read.entryIds[0]);
  const extra = read.entryIds.indexOf(loaded.entryIds[0]);
  if (above < 0 && extra < 0) return read;
  return {
    ...read,
    messages: [...loaded.messages.slice(0, Math.max(above, 0)), ...read.messages.slice(Math.max(extra, 0))],
    entryIds: [...loaded.entryIds.slice(0, Math.max(above, 0)), ...read.entryIds.slice(Math.max(extra, 0))],
    oldestEntryId: loaded.oldestEntryId,
    hasMore: loaded.hasMore,
    turnsBefore: loaded.turnsBefore,
  };
}

/** How many messages an older page put above the ones `shown`; 0 when anything else changed too. */
export function messagesAddedAbove(
  shown: Pick<HistoryWindow, "messages" | "entryIds">,
  now: Pick<HistoryWindow, "messages" | "entryIds">,
): number {
  const added = now.entryIds.indexOf(shown.entryIds[0]);
  return added > 0 && now.messages.length === added + shown.messages.length && now.messages.at(-1) === shown.messages.at(-1) ? added : 0;
}

/** Compare the committed slice, not the data waiting in a deferred render. */
export function rowsArrivedAbove(
  prev: { from: number; cursor: string | null; entryIds: readonly string[] },
  next: { from: number; cursor: string | null; entryIds: readonly string[] },
): boolean {
  if (prev.entryIds.length <= prev.from) return false;
  if (prev.cursor === next.cursor) return next.from < prev.from;
  const previousFirst = prev.entryIds[prev.from];
  return Boolean(previousFirst && next.entryIds.indexOf(previousFirst) > next.from);
}

interface SearchHistoryPosition {
  sid: string;
  leafId: string | null;
  navigation: number;
  window: number;
  entryIds: readonly string[];
  before: string | null;
  hasMore: boolean;
  tree?: readonly SessionTreeNode[];
}

/** A projected node's compressed IDs are its ancestors in root-to-leaf order. */
function descendsFrom(tree: readonly SessionTreeNode[], leaf: string, ancestor: string): boolean {
  const pending = tree.map((node) => ({ node, seenAncestor: false }));
  while (pending.length) {
    const { node, seenAncestor } = pending.pop()!;
    const compressed = node.compressedEntryIds ?? [];
    const ancestorIndex = compressed.indexOf(ancestor);
    const leafIndex = compressed.indexOf(leaf);
    if (leafIndex >= 0) return seenAncestor || (ancestorIndex >= 0 && ancestorIndex < leafIndex);
    if (node.entry.id === leaf) return seenAncestor || ancestorIndex >= 0;
    const seen = seenAncestor || ancestorIndex >= 0 || node.entry.id === ancestor;
    for (const child of node.children) pending.push({ node: child, seenAncestor: seen });
  }
  return false;
}

// A summary can omit the previous leaf's ID. Ask for ancestry only, not the
// full tree or a display page that could reach far back just to prove it.
async function confirmAncestor(sid: string, leafId: string, ancestor: string, signal: AbortSignal): Promise<boolean> {
  try {
    const query = new URLSearchParams({ leafId, ancestor });
    const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${query}`, { signal });
    if (!response.ok) return false;
    const proof = await response.json() as { leafId?: string; hasAncestor?: boolean };
    return proof?.leafId === leafId && proof.hasAncestor === true;
  } catch {
    return false;
  }
}

/** Undefined means invalidated, not a miss. Only a replacement on the same branch gets one retry. */
export async function locateHistoryEntry(
  sid: string,
  entryId: string,
  readPosition: () => SearchHistoryPosition | undefined,
  load: (position: SearchHistoryPosition, before: string) => Promise<{ entryIds: readonly string[] } | undefined>,
  signal: AbortSignal,
): Promise<{ window: number } | null | undefined> {
  const original = readPosition();
  if (!original || original.sid !== sid) return;
  let position = original;
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    if (position.entryIds.includes(entryId)) return { window: position.window };
    if (!position.before || !position.hasMore) return null;
    const page = await load(position, position.before);
    let current = readPosition();
    if (signal.aborted || !current || current.sid !== sid || current.navigation !== original.navigation) return;
    if (current.window === position.window) {
      if (current.leafId !== position.leafId) return;
      return page?.entryIds.includes(entryId) || current.entryIds.includes(entryId)
        ? { window: current.window }
        : null;
    }
    if (attempt !== 0) return;
    const { leafId, window } = current;
    const oldLeaf = position.leafId;
    if (leafId !== oldLeaf) {
      if (!leafId || !oldLeaf) return;
      // The old leaf itself, not any shared prefix entry, establishes descent.
      if (!current.entryIds.includes(oldLeaf) && !(current.tree && descendsFrom(current.tree, leafId, oldLeaf))) {
        if (!await confirmAncestor(sid, leafId, oldLeaf, signal)) return;
        current = readPosition();
        if (signal.aborted || !current || current.sid !== sid || current.navigation !== original.navigation
          || current.window !== window || current.leafId !== leafId) return;
      }
    }
    position = current;
  }
}

type ScrollContainer = Pick<Element, "scrollHeight" | "scrollTop" | "clientHeight" | "getBoundingClientRect">;
/** The in-flight lock and cursor belong to the hook's history window. */
export class ChatHistoryPaging {
  private loading: { window: number } | null = null;
  private requested: { window: number; before: string } | null = null;

  readonly getWindow: () => number | undefined;

  constructor(getWindow: () => number | undefined) {
    this.getWindow = getWindow;
  }

  isCurrent(window: number): boolean {
    return window === this.getWindow();
  }

  isLoading(window: number): boolean {
    return this.loading?.window === window;
  }

  begin(window: number): (() => void) | undefined {
    if (!this.isCurrent(window) || this.isLoading(window)) return;
    const loading = this.loading = { window };
    return () => { if (this.loading === loading) this.loading = null; };
  }

  alreadyRequested(window: number, before: string): boolean {
    return this.requested?.window === window && this.requested.before === before;
  }

  syncCursor(window: number, cursor: string | null | undefined): void {
    // Keep the requested cursor until the next cursor renders, even if the request settled.
    if (this.requested?.window === window && this.requested.before !== cursor) this.requested = null;
  }

  async loadPage<T>(window: number, before: string, load: () => Promise<T>): Promise<T | undefined> {
    if (!this.isCurrent(window)) return;
    const request = this.requested = { window, before };
    let context: T | undefined;
    try {
      context = await load();
      return context;
    } finally {
      // Nothing landed: permit a retry without clearing a newer request for the same cursor.
      if (!context && this.requested === request) this.requested = null;
    }
  }
}

/** What the sentinel at the top of the message list acts on when it comes into view. */
export interface HistorySentinelState {
  paging: ChatHistoryPaging;
  window: number;
  hasEarlierMessages: boolean;
  historyCursor: string | null | undefined;
  /** Read when the sentinel shows. */
  sessionId: () => string | null | undefined;
  loadOlderPage: (sessionId: string, before: string) => Promise<unknown>;
}

/** The sentinel's IntersectionObserver report: load the next page of older messages. */
export function onHistorySentinel(entries: readonly { isIntersecting: boolean }[], state: HistorySentinelState): void {
  const { paging, window } = state;
  // A callback can carry several reports, oldest first. Only the last says
  // whether the sentinel is in view now.
  if (!entries[entries.length - 1]?.isIntersecting || !state.hasEarlierMessages || !paging.isCurrent(window)) return;
  const oldestId = state.historyCursor;
  if (!oldestId || paging.alreadyRequested(window, oldestId)) return;
  const sid = state.sessionId();
  if (!sid) return;
  const end = paging.begin(window);
  if (!end) return;
  void state.loadOlderPage(sid, oldestId).finally(end);
}
