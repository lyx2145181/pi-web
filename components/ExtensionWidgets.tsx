"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useBackToClose } from "@/hooks/useBackToClose";
import { useI18n } from "@/hooks/useI18n";
import { createTopPanelEscapeListener, isPressOutside } from "@/lib/top-panel-dismiss";
import { AnsiText } from "@/components/AnsiText";
import type { ExtensionWidgetItem } from "@/lib/types";

export const WIDGET_UPDATE_IDLE_MS = 1100;

export function formatExtensionWidgetContent(lines: string[]): string {
  return lines.join("\n");
}

export function snapshotExtensionWidgetContents(
  widgets: ExtensionWidgetItem[],
): Map<string, string[]> {
  return new Map(widgets.map((widget) => [widget.key, [...widget.lines]]));
}

export function getUpdatedExtensionWidgetKeys(
  previous: ReadonlyMap<string, readonly string[]> | null,
  next: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!previous) return [];
  return Array.from(next, ([key, lines]) => {
    const previousLines = previous.get(key);
    if (!previousLines || previousLines.length !== lines.length) {
      return previousLines ? key : null;
    }
    return lines.some((line, index) => line !== previousLines[index]) ? key : null;
  }).filter((key): key is string => key !== null);
}

export function getNextExpandedWidgetKey(
  currentKey: string | null,
  requestedKey: string,
): string | null {
  return currentKey === requestedKey ? null : requestedKey;
}

/**
 * `children` (the status line) joins the triggers in one row, so the whole row
 * scrolls sideways together; the expanded panel stays above it, out of the scroll.
 */
export function ExtensionWidgets({ widgets, children }: { widgets: ExtensionWidgetItem[]; children?: ReactNode }) {
  const { t } = useI18n();
  const idPrefix = useId();
  const previousContentsRef = useRef<Map<string, string[]> | null>(null);
  const updateClearTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // A floating widget covers the composer, so even short ones open only on request.
  const [expandedWidgetKey, setExpandedWidgetKey] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const triggersRef = useRef<HTMLDivElement>(null);
  const [updatingWidgetKeys, setUpdatingWidgetKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    const nextContents = snapshotExtensionWidgetContents(widgets);
    const updatedKeys = getUpdatedExtensionWidgetKeys(
      previousContentsRef.current,
      nextContents,
    );
    previousContentsRef.current = nextContents;

    for (const [key, timer] of updateClearTimersRef.current) {
      if (nextContents.has(key)) continue;
      clearTimeout(timer);
      updateClearTimersRef.current.delete(key);
    }

    setUpdatingWidgetKeys((current) => {
      const next = new Set(Array.from(current).filter((key) => nextContents.has(key)));
      for (const key of updatedKeys) next.add(key);
      if (
        next.size === current.size
        && Array.from(next).every((key) => current.has(key))
      ) return current;
      return next;
    });

    for (const key of updatedKeys) {
      const currentTimer = updateClearTimersRef.current.get(key);
      if (currentTimer) clearTimeout(currentTimer);
      updateClearTimersRef.current.set(key, setTimeout(() => {
        updateClearTimersRef.current.delete(key);
        setUpdatingWidgetKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, WIDGET_UPDATE_IDLE_MS));
    }
  }, [widgets]);

  useEffect(() => () => {
    for (const timer of updateClearTimersRef.current.values()) clearTimeout(timer);
    updateClearTimersRef.current.clear();
  }, []);

  const expandedWidget = widgets.find((widget) => (
    widget.key === expandedWidgetKey
    && widget.lines.length > 0
  ));

  const openKey = expandedWidget?.key;
  useBackToClose(openKey !== undefined, () => setExpandedWidgetKey(null));
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) {
      setExpandedWidgetKey(null);
      return;
    }
    // A split chat or tall custom footer can leave less room than the viewport cap.
    const chat = panel.closest(".chat-content");
    const shelf = panel.parentElement;
    const bounds = chat && shelf && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          const room = shelf.getBoundingClientRect().top - chat.getBoundingClientRect().top;
          panel.style.setProperty("--widget-room", `${Math.max(0, room)}px`);
        })
      : null;
    if (chat && shelf && bounds) {
      bounds.observe(chat);
      bounds.observe(shelf);
    }
    panel.focus({ preventScroll: true });
    const escape = createTopPanelEscapeListener(document, () => panel, (restoreFocus) => {
      if (restoreFocus) triggersRef.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus();
      setExpandedWidgetKey(null);
    });
    const outside = (event: Event) => {
      if (isPressOutside(event, panel) && isPressOutside(event, triggersRef.current)) {
        setExpandedWidgetKey(null);
      }
    };
    // Take Escape before a pinned Debug panel's document listener. Moving focus
    // back to the composer must reveal it, even without a pointer press.
    document.addEventListener("keydown", escape, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      bounds?.disconnect();
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [openKey]);

  if (widgets.length === 0) return null;
  const expandedIndex = expandedWidget ? widgets.indexOf(expandedWidget) : -1;
  const toggleWidget = (widget: ExtensionWidgetItem) => {
    setExpandedWidgetKey((current) => getNextExpandedWidgetKey(current, widget.key));
  };

  return (
    <>
      {expandedWidget && (
        <section
          key={expandedWidget.key}
          ref={panelRef}
          id={`${idPrefix}-panel-${expandedIndex}`}
          className="extension-widget-panel"
          aria-labelledby={`${idPrefix}-trigger-${expandedIndex}`}
          tabIndex={0}
        >
          <pre className="extension-widget-content">
            <AnsiText text={formatExtensionWidgetContent(expandedWidget.lines)} cells />
          </pre>
        </section>
      )}
      <div className="extension-status-row">
        <div ref={triggersRef} className="extension-widget-triggers" aria-label={t("chat.extensionWidgets")}>
          {widgets.map((widget, index) => {
            const expandable = widget.lines.length > 0;
            const expanded = expandable && widget.key === expandedWidget?.key;
            const updating = updatingWidgetKeys.has(widget.key);
            const lineCountLabel = t(
              widget.lines.length === 1 ? "chat.extensionWidgetLine" : "chat.extensionWidgetLines",
              { count: widget.lines.length },
            );
            const placementLabel = t(
              widget.placement === "belowEditor"
                ? "chat.extensionWidgetBelow"
                : "chat.extensionWidgetAbove",
            );
            const triggerId = `${idPrefix}-trigger-${index}`;
            const panelId = `${idPrefix}-panel-${index}`;
            const content = (
              <>
                <span className="extension-widget-update-pulse" aria-hidden="true" />
                <span className="extension-widget-placement" aria-hidden="true">
                  <svg
                    className="extension-widget-placement-icon"
                    viewBox="0 0 8 6"
                    width="8"
                    height="6"
                    data-direction={widget.placement === "belowEditor" ? "down" : "up"}
                    focusable="false"
                  >
                    <path
                      d={widget.placement === "belowEditor"
                        ? "M0 0h8L4 6z"
                        : "M4 0l4 6H0z"}
                    />
                  </svg>
                </span>
                <span className="extension-widget-key">{widget.key}</span>
              </>
            );

            return expandable ? (
              <button
                key={widget.key}
                id={triggerId}
                type="button"
                className={`extension-widget-trigger${expanded ? " is-expanded" : ""}${updating ? " is-updating" : ""}`}
                aria-controls={expanded ? panelId : undefined}
                aria-expanded={expanded}
                aria-label={`${placementLabel}: ${widget.key}, ${lineCountLabel}`}
                title={`${widget.key} - ${placementLabel} - ${expanded ? t("i18n.collapse") : t("i18n.expand")}`}
                onClick={() => toggleWidget(widget)}
              >
                {content}
              </button>
            ) : (
              <div
                key={widget.key}
                className={`extension-widget-trigger${updating ? " is-updating" : ""}`}
                aria-label={`${placementLabel}: ${widget.key}, ${lineCountLabel}`}
                title={`${widget.key} - ${placementLabel}`}
              >
                {content}
              </div>
            );
          })}
        </div>
        {children}
      </div>
    </>
  );
}
