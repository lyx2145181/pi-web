/**
 * How the top bar's panels (agents, branches, system prompt, tools, session info, debug) close
 * without their button: Escape for each of them, or a press outside for light-dismiss panels.
 * Client-safe: the document and the bar are passed in, so tests can hand over stand-ins.
 */

export type TopPanel = "agents" | "branches" | "system" | "tools" | "session" | "debug";

/**
 * Whether a press outside the top bar closes the panel. The Debug panel is there to watch the chat
 * while it is used (it stays open across a session switch too). Branches can opt out during one opening.
 */
export function closesOnOutsidePress(panel: TopPanel, branchPanelPinned = false): boolean {
  return panel !== "debug" && !(panel === "branches" && branchPanelPinned);
}

/** Whether a press landed outside the top bar, whose DOM holds its buttons and the open panel. */
export function isPressOutside(event: Pick<Event, "composedPath">, topBar: EventTarget | null): boolean {
  return topBar !== null && !event.composedPath().includes(topBar);
}

/** Touch adjustment can pick a clipped transcript action from nearby blank space. */
export function rejectOccludedBranchPress(event: PointerEvent, topBar: Element | null): void {
  if (event.pointerType !== "touch" || !(event.target instanceof Element)) return;
  const button = event.target.closest("button[data-transcript-branch-write]");
  const panel = button && topBar?.querySelector(".branch-panel");
  if (!button || !panel) return;
  const hit = button.ownerDocument.elementFromPoint(event.clientX, event.clientY);
  const action = button.getBoundingClientRect();
  const edge = panel.getBoundingClientRect();
  if (!button.contains(hit) || (action.left < edge.right && action.right > edge.left
    && action.top < edge.bottom && action.bottom > edge.top)) event.preventDefault();
}

export interface EscapeEvent {
  key: string;
  defaultPrevented: boolean;
  /** Set once a handler stopped it: React's handlers run from `document` too, before the panel's. */
  cancelBubble?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Whether an Escape that reached `document` closes the panel: not one something nearer took
 * (a menu, ChatInput stopping a run: preventDefault; the sidebar's search clearing itself:
 * stopPropagation), not an IME's, and not while a dialog is open over the page. Taking it
 * (preventDefault) keeps the window's Stop shortcut from also stopping the run.
 */
export function shouldCloseTopPanelOnEscape(event: EscapeEvent, dialogOpen: boolean): boolean {
  return event.key === "Escape"
    && !event.defaultPrevented
    && !event.cancelBubble
    && !event.isComposing
    && event.keyCode !== 229
    && !dialogOpen;
}

/** The part of `document` the panel's Escape reads; tests hand over a stand-in. */
export interface TopPanelEscapeDocument {
  readonly activeElement: Element | null;
  querySelector(selector: string): Element | null;
}

/**
 * The open panel's Escape listener for `document`. `onClose` hears whether focus was inside the top
 * bar, whose panel leaves the page with it: the caller then gives focus back to the panel's button.
 * Focus anywhere else (the composer) stays where it is.
 */
export function createTopPanelEscapeListener(
  doc: TopPanelEscapeDocument,
  topBar: () => { contains(other: Element | null): boolean } | null,
  onClose: (restoreFocus: boolean) => void,
): (event: EscapeEvent & { preventDefault(): void }) => void {
  return (event) => {
    if (!shouldCloseTopPanelOnEscape(event, doc.querySelector('[aria-modal="true"]') !== null)) return;
    event.preventDefault();
    const active = doc.activeElement;
    onClose(Boolean(active && topBar()?.contains(active)));
  };
}
