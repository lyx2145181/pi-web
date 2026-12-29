import type { PluginUiCardRequest } from "./PluginUiCard";
import type { WebCardDismissHandler } from "./WebCardFrame";

export function isFloatingCommandCard(request: PluginUiCardRequest, hasCard: boolean): boolean {
  const card = request.webCard;
  return hasCard && !!card && "placement" in card && card.placement === "float";
}

/** The existing non-modal panel covers just its own chat. Only its exposed backdrop
 * is a light-dismiss target; no guessing which transcript rows are empty. */
export function listenForCardDismiss({ backdrop, onDismiss }: {
  backdrop: HTMLElement;
  onDismiss: WebCardDismissHandler;
}) {
  const doc = backdrop.ownerDocument;
  let press: PointerEvent | null = null;
  const reset = () => { press = null; };
  const down = (event: PointerEvent) => {
    press = event.target === backdrop && event.isPrimary && event.button === 0 ? event : null;
  };
  const move = (event: PointerEvent) => {
    if (!press) return;
    if (event.pointerId !== press.pointerId || Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 6) reset();
  };
  const click = (event: MouseEvent) => {
    const outside = press && event.target === backdrop;
    reset();
    if (!outside) return;
    event.stopPropagation();
    onDismiss("outside");
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    if (!backdrop.contains(doc.activeElement) && doc.activeElement !== doc.body) return;
    if (doc.querySelector('[aria-modal="true"], dialog[open], [data-top-panel-button][aria-pressed="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss("escape");
  };
  backdrop.addEventListener("pointerdown", down, true);
  backdrop.addEventListener("pointermove", move);
  backdrop.addEventListener("pointerup", move);
  backdrop.addEventListener("pointercancel", reset);
  backdrop.addEventListener("click", click);
  doc.addEventListener("keydown", escape);
  return () => {
    backdrop.removeEventListener("pointerdown", down, true);
    backdrop.removeEventListener("pointermove", move);
    backdrop.removeEventListener("pointerup", move);
    backdrop.removeEventListener("pointercancel", reset);
    backdrop.removeEventListener("click", click);
    doc.removeEventListener("keydown", escape);
  };
}
