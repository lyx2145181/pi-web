import type { SessionTreeNode } from "./types";

export const VISIBLE_PAGE_SIZE = 50;
export const CHAT_SCROLL_TAIL_TOLERANCE = 8;
export const CHAT_SCROLL_REATTACH_TOLERANCE = 96;

export function getVisibleRenderWindow(totalCount: number, visibleCount: number): {
  startIndex: number;
  hasMore: boolean;
} {
  const clampedVisibleCount = Math.min(Math.max(visibleCount, 0), Math.max(totalCount, 0));
  const startIndex = Math.max(0, totalCount - clampedVisibleCount);
  return { startIndex, hasMore: startIndex > 0 };
}

export function getNextVisibleCount(currentVisibleCount: number, pageSize = VISIBLE_PAGE_SIZE): number {
  return currentVisibleCount + pageSize;
}

export function captureScrollDistance(scrollHeight: number, scrollTop: number): number {
  return scrollHeight - scrollTop;
}

export function restoreScrollTop(scrollHeight: number, savedDistance: number): number {
  return Math.max(0, scrollHeight - savedDistance);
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
  for (const row of Array.from(rows.children)) {
    const entryId = (row as HTMLElement).dataset.entryId;
    if (!entryId) continue;
    const rect = row.getBoundingClientRect();
    if (rect.top >= viewportTop + clientHeight) break;
    if (rect.bottom > viewportTop + 1) return { entryId, offset: rect.top - viewportTop, distance };
  }
  return fromTheBottom;
}

/** Puts the reader back where they were: their entry row, else by the distance from the bottom. */
export function restoreScrollAnchor(container: ScrollContainer, rows: Element, anchor: ScrollAnchor): void {
  const row = anchor.entryId
    ? Array.from(rows.children).find((child) => (child as HTMLElement).dataset.entryId === anchor.entryId)
    : undefined;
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

/** Undefined means invalidated, not a miss. Only a replacement on the same branch gets one retry. */
export async function locateHistoryEntry(
  sid: string,
  entryId: string,
  readPosition: () => SearchHistoryPosition | undefined,
  load: (position: SearchHistoryPosition, before: string) => Promise<{ entryIds: readonly string[] } | undefined>,
  signal: AbortSignal,
): Promise<{ window: number; entries: number } | null | undefined> {
  const original = readPosition();
  if (!original || original.sid !== sid) return;
  let position = original;
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    if (position.entryIds.includes(entryId)) return { window: position.window, entries: position.entryIds.length };
    if (!position.before || !position.hasMore) return null;
    const page = await load(position, position.before);
    const current = readPosition();
    if (signal.aborted || !current || current.sid !== sid || current.navigation !== original.navigation) return;
    if (current.leafId !== position.leafId) {
      // A changed leaf is safe only when the new authoritative path extends
      // the old leaf. Overlapping visible history alone can be a sibling fork.
      if (current.window === position.window || !current.leafId || !position.leafId
        || !current.tree || !descendsFrom(current.tree, current.leafId, position.leafId)) return;
    }
    if (current.window === position.window) {
      return page?.entryIds.includes(entryId) || current.entryIds.includes(entryId)
        ? { window: current.window, entries: current.entryIds.length }
        : null;
    }
    position = current;
  }
}

type ScrollContainer = Pick<Element, "scrollHeight" | "scrollTop" | "clientHeight" | "getBoundingClientRect">;
type RestoreAfter = { firstMessage: object } | { visibleCount: number } | { sideExpanded: true };
type OwnedScrollAnchor = {
  window: number;
  container: ScrollContainer;
  position: ScrollAnchor;
  after: RestoreAfter | null;
};

/** Cursor, in-flight lock and scroll anchor all belong to the hook's history window. */
export class ChatHistoryPaging {
  private loading: { window: number } | null = null;
  private requested: { window: number; before: string } | null = null;
  private anchor: OwnedScrollAnchor | null = null;

  readonly getWindow: () => number;

  constructor(getWindow: () => number) {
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

  async loadPage<T>(
    window: number,
    before: string,
    load: (onPrepend: (firstMessage: object) => void) => Promise<T>,
    container?: ScrollContainer | null,
    rows?: Element | null,
  ): Promise<T | undefined> {
    if (!this.isCurrent(window)) return;
    const request = this.requested = { window, before };
    const anchor = container ? this.capture(window, container, rows, null) : null;
    let context: T | undefined;
    try {
      context = await load((firstMessage) => {
        // The hook calls this only for an accepted, nonempty prepend, before scheduling its render.
        if (anchor && this.anchor === anchor && this.requested === request && this.isCurrent(window)) {
          anchor.after = { firstMessage };
        }
      });
      return context;
    } finally {
      // Nothing landed: permit a retry, but do not clear a newer request for the same cursor.
      if (!context && this.requested === request) this.requested = null;
      if (anchor && this.anchor === anchor && (!context || !anchor.after || !this.isCurrent(window))) this.anchor = null;
    }
  }

  widen(window: number, container: ScrollContainer, visibleCount: number, rows?: Element | null): void {
    this.capture(window, container, rows, { visibleCount });
  }

  revealSideHistory(window: number, container: ScrollContainer, rows: Element | null): void {
    this.capture(window, container, rows, { sideExpanded: true });
  }

  private capture(window: number, container: ScrollContainer, rows: Element | null | undefined, after: RestoreAfter | null): OwnedScrollAnchor {
    return this.anchor = { window, container, after, position: this.capturePosition(container, rows) };
  }

  private capturePosition(container: ScrollContainer, rows?: Element | null): ScrollAnchor {
    return rows ? captureScrollAnchor(container, rows) : {
      entryId: null, offset: 0, distance: captureScrollDistance(container.scrollHeight, container.scrollTop),
    };
  }

  cancelAnchor(window: number): void {
    if (this.anchor?.window === window) this.anchor = null;
  }

  track(container: ScrollContainer, rows?: Element | null): void {
    const anchor = this.anchor;
    if (anchor?.container === container && this.isCurrent(anchor.window) && !anchor.after) {
      anchor.position = this.capturePosition(container, rows);
    }
  }

  restore(container: ScrollContainer | null, visibleCount: number, messages: readonly object[], rows?: Element | null, sideExpanded = false): void {
    const anchor = this.anchor;
    if (!anchor) return;
    if (anchor.container !== container || !this.isCurrent(anchor.window)) {
      this.anchor = null;
      return;
    }
    const after = anchor.after;
    if (!after) return;
    // Match the exact applied prepend, not an unrelated change in row count.
    if ("firstMessage" in after) {
      if (messages[0] !== after.firstMessage || visibleCount < messages.length) return;
    } else if ("visibleCount" in after ? visibleCount < after.visibleCount : !sideExpanded) return;
    this.anchor = null;
    if (rows) restoreScrollAnchor(container, rows, anchor.position);
    else container.scrollTop = restoreScrollTop(container.scrollHeight, anchor.position.distance);
  }
}

/** What the sentinel at the top of the message list acts on when it comes into view. */
export interface HistorySentinelState {
  container: ScrollContainer;
  rows?: Element | null;
  paging: ChatHistoryPaging;
  window: number;
  visibleCount: number;
  hasEarlierMessages: boolean;
  historyCursor: string | null | undefined;
  /** Read when the sentinel shows. */
  sessionId: () => string | null | undefined;
  setVisibleCount: (update: (current: number) => number) => void;
  loadOlderPage: (sessionId: string, before: string) => Promise<unknown>;
}

/** The sentinel's IntersectionObserver report: widen the window, or load the next page of older messages. */
export function onHistorySentinel(entries: readonly { isIntersecting: boolean }[], state: HistorySentinelState): void {
  const { container, paging, window } = state;
  if (!entries[0]?.isIntersecting || !paging.isCurrent(window) || paging.isLoading(window)) return;
  if (!state.hasEarlierMessages) {
    // Loaded messages can render as multiple rows. Widen the window, then
    // renew the observer in case the sentinel stays in view.
    paging.widen(window, container, getNextVisibleCount(state.visibleCount), state.rows);
    state.setVisibleCount(getNextVisibleCount);
    return;
  }
  const oldestId = state.historyCursor;
  if (!oldestId || paging.alreadyRequested(window, oldestId)) return;
  const sid = state.sessionId();
  if (!sid) return;
  const end = paging.begin(window);
  if (!end) return;
  void state.loadOlderPage(sid, oldestId).finally(end);
}
