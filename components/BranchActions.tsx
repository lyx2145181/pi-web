import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { hiddenBy, type BranchControls, type BranchRoute } from "@/lib/branch-routes";
import { scrollParent } from "@/lib/scroll-parent";

type Target = { entryId: string; nonce: number };
type Location = { entryId: string; scroller: HTMLElement; routeId: string; latestTurn: string | undefined; locked: boolean; release: () => void };

const BranchContext = createContext<{
  controls: BranchControls;
  owner: ReadonlyMap<string, BranchRoute>;
  next: ReadonlyMap<string, BranchRoute[]>;
  childrenAt: ReadonlyMap<string, BranchRoute[]>;
  target: Target | null;
  onClear: () => void;
  location: Location | null;
  setLocation: (location: Location | null) => void;
} | null>(null);

export function BranchActionsProvider({ controls, target, onClear, onLocated, children }: {
  controls: BranchControls | null;
  target: Target | null;
  onClear: () => void;
  onLocated: (entryId: string | null) => void;
  children: ReactNode;
}) {
  const [location, setLocation] = useState<Location | null>(null);
  const book = controls?.book;
  const routeId = book?.current;
  const latestTurn = book?.routes.find((route) => route.id === routeId)?.turns.at(-1);
  const activeLocation = location && location.routeId === routeId && location.latestTurn === latestTurn
    && (!controls?.locked || controls.changing || location.locked) ? location : null;
  if (location && !activeLocation) setLocation(null);
  // Expose the reading area before the answer measures the panel in the next frame.
  const located = target?.entryId ?? activeLocation?.entryId ?? null;
  useLayoutEffect(() => { onLocated(located); }, [located, onLocated]);
  useEffect(() => () => activeLocation?.release(), [activeLocation]);
  const index = useMemo(() => {
    const owner = new Map<string, BranchRoute>();
    const next = new Map<string, BranchRoute[]>();
    const childrenAt = new Map<string, BranchRoute[]>();
    if (book) {
      const byId = new Map(book.routes.map((route) => [route.id, route]));
      const anchor = (route: BranchRoute): string => {
        for (let part: BranchRoute | undefined = route; part; part = part.parentId ? byId.get(part.parentId) : undefined) {
          if (part.forkId) return part.forkId;
        }
        return "";
      };
      for (const route of book.routes) {
        for (const turn of route.turns) owner.set(turn, route);
        for (const gift of route.handoffs ?? []) {
          if (gift.entryId) owner.set(gift.entryId, route);
        }
        if (route.parentId === book.current && !hiddenBy(book, route.id)) {
          const key = anchor(route);
          const siblings = childrenAt.get(key) ?? [];
          siblings.push(route);
          childrenAt.set(key, siblings);
        }
      }
      for (let route = byId.get(book.current); route?.parentId; route = byId.get(route.parentId)) {
        const key = anchor(route);
        next.set(key, [route, ...(next.get(key) ?? [])]);
      }
    }
    return { owner, next, childrenAt };
  }, [book]);
  const value = useMemo(() => controls ? { controls, ...index, target, onClear, location: activeLocation, setLocation } : null,
    [controls, index, target, onClear, activeLocation]);
  return <BranchContext.Provider value={value}>{children}</BranchContext.Provider>;
}

function useBranchText() {
  const { locale } = useI18n();
  return (en: string, zh: string) => locale.startsWith("zh") ? zh : en;
}

function Icon({ mark = false }: { mark?: boolean }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {mark ? <path d="M6 3h12v18l-6-4-6 4z" /> : <><path d="M6 3v12m0 0c0-7 12-1 12-8" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="4" r="3" /></>}
  </svg>;
}

export function ComposerBranchButton() {
  const ctx = useContext(BranchContext);
  const text = useBranchText();
  if (!ctx) return null;
  const label = text("Create a branch from the latest message", "从当前末尾创建分支");
  return <button type="button" className="branch-action branch-composer-button" title={label} aria-label={label} disabled={ctx.controls.locked} onClick={() => { void ctx.controls.act({ kind: "create" }); }}>
    <Icon /><span>{text("Branch", "分支")}</span>
  </button>;
}

// Both tail controls leave the saved-position view before measuring the scroll destination.
export function BranchReturnToLatestButton({ onClick, ...props }: ComponentPropsWithoutRef<"button">) {
  const ctx = useContext(BranchContext);
  return <button {...props} onClick={(event) => {
    if (ctx?.location) {
      ctx.location.release();
      ctx.setLocation(null);
    }
    onClick?.(event);
  }} />;
}

export function BranchLocationHint() {
  const ctx = useContext(BranchContext);
  const text = useBranchText();
  const current = ctx?.controls.book.routes.find((route) => route.id === ctx.controls.book.current);
  if (!ctx?.location || !current || ctx.location.routeId !== current.id || !ctx.location.scroller.isConnected) return null;
  const { scroller } = ctx.location;
  return <div className="branch-location-hint">
    <span className="branch-action-cut">{text("Send to:", "发送到：")} {current.name} · {text("Latest", "最新位置")}</span>
    <BranchReturnToLatestButton type="button" className="branch-action" onClick={() => {
      scroller.scrollTop = scroller.scrollHeight;
    }}>{text("Back to latest ↓", "回到末尾 ↓")}</BranchReturnToLatestButton>
  </div>;
}

export function BranchAnswerBody({ entryId, children }: { entryId?: string; children: ReactNode }) {
  const ctx = useContext(BranchContext);
  const ref = useRef<HTMLDivElement>(null);
  const target = entryId && ctx?.owner.has(entryId) && ctx.target?.entryId === entryId ? ctx.target : null;
  const routeId = ctx?.controls.book.current;
  const latest = useRef(ctx);
  useEffect(() => { latest.current = ctx; }, [ctx]);
  const nonce = target?.nonce;
  useEffect(() => {
    const body = ref.current;
    if (nonce === undefined || !entryId || !body || !routeId) return;
    const scroller = scrollParent(body);
    if (!scroller) return;
    const frame = requestAnimationFrame(() => {
      const { top, bottom, left, right } = scroller.getBoundingClientRect();
      latest.current?.location?.release();
      const reply = body.getBoundingClientRect();
      let uncoveredTop = top;
      for (const host of document.querySelectorAll(".branch-panel-host")) {
        const rect = host.getBoundingClientRect();
        if (rect.width && rect.height && rect.right > Math.max(left, reply.left) && rect.left < Math.min(right, reply.right) && rect.top < bottom && rect.bottom > top) {
          uncoveredTop = Math.max(uncoveredTop, Math.min(rect.bottom, bottom - 24));
        }
      }
      const offset = Math.max(8, (bottom - uncoveredTop - reply.height) / 2);
      const destination = scroller.scrollTop + reply.top - uncoveredTop - offset;
      // Near the head there may not be enough scroll range to clear a panel.
      // Add only the missing lead-in until the reader returns to the tail.
      const padding = scroller.style.paddingTop;
      const added = Math.max(0, -destination);
      if (added) scroller.style.paddingTop = `${parseFloat(getComputedStyle(scroller).paddingTop) + added}px`;
      const installed = scroller.style.paddingTop;
      let released = false;
      const release = () => {
        if (!released && added && scroller.style.paddingTop === installed) scroller.style.paddingTop = padding;
        released = true;
      };
      scroller.scrollTop = destination + added;
      // A synchronous scroll puts the answer in view before the highlight starts.
      body.getAnimations().forEach((animation) => { if (animation.id === "branch-location") animation.cancel(); });
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const highlight = { backgroundColor: "var(--bg-selected)", boxShadow: "-3px 0 var(--accent)" };
      body.animate([highlight, reducedMotion ? highlight : { backgroundColor: "transparent", boxShadow: "none" }], {
        id: "branch-location", duration: 1700,
      });
      const current = latest.current;
      if (!current) { release(); return; }
      const latestTurn = current.controls.book.routes.find((route) => route.id === routeId)?.turns.at(-1);
      current.setLocation({ entryId, scroller, routeId, latestTurn, locked: current.controls.locked, release });
      current.onClear();
    });
    return () => cancelAnimationFrame(frame);
  }, [entryId, nonce, routeId]);
  return <div ref={ref} className="branch-answer-body">{children}</div>;
}

export function BranchAnswerActions({ entryId, answer }: { entryId: string; answer: string }) {
  const ctx = useContext(BranchContext);
  const text = useBranchText();
  const details = useRef<HTMLDetailsElement>(null);
  const blockedWritePress = useRef<HTMLButtonElement | null>(null);
  const inputId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const editing = draft !== null;
  useEffect(() => {
    if (!editing) return;
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [editing]);
  if (!ctx?.owner.has(entryId)) return null;
  const { book, locked, act, locate, suggest } = ctx.controls;
  if (hiddenBy(book, ctx.owner.get(entryId)!.id, entryId)) return null;
  const mark = book.marks.find((item) => item.entryId === entryId);
  const fallback = () => {
    const chars = Array.from(answer.trim().replace(/\s+/g, " "));
    return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : chars.join("") || text("Saved point", "保存点");
  };
  const guardedWrite = (commit: () => void) => ({
    "data-transcript-branch-write": "",
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      blockedWritePress.current = event.defaultPrevented ? event.currentTarget : null;
    },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const blocked = blockedWritePress.current === event.currentTarget;
      blockedWritePress.current = null;
      if (event.detail === 0 || !blocked) commit(); // Keep keyboard activation.
    },
  });
  const fork = () => { void act({ kind: "create", entryId }); };
  const close = () => { if (details.current) details.current.open = false; };
  const save = async (name: string | null) => {
    setBusy(true);
    try {
      if (await act({ kind: "mark", entryId, name })) setDraft(null);
    } finally {
      setBusy(false);
    }
  };
  const generate = async () => {
    const request = ++generation.current;
    setError(null);
    setGenerating(true);
    try {
      const name = (await suggest(entryId)).trim();
      if (!name) throw new Error("Empty suggestion");
      if (request === generation.current) setDraft(name.slice(0, 160));
    } catch {
      if (request === generation.current) setError(text("Could not generate a saved point name.", "无法生成保存点名称。"));
    } finally {
      if (request === generation.current) setGenerating(false);
    }
  };
  const cancel = () => {
    generation.current++;
    setDraft(null);
    setGenerating(false);
    setError(null);
  };
  const generateLabel = text("Generate saved point name", "生成保存点名称");
  return <>
    {mark && (editing ? <form className="branch-mark-edit" onSubmit={(event) => {
      event.preventDefault();
      const name = draft?.trim();
      if (name && !locked && !busy && !generating) void save(name);
    }}>
      <label htmlFor={inputId} className="sr-only">{text("Saved point name", "保存点名称")}</label>
      <input id={inputId} ref={input} value={draft ?? ""} maxLength={160} required onChange={(event) => {
        generation.current++;
        setGenerating(false);
        setError(null);
        setDraft(event.target.value);
      }} />
      <button type="button" className="branch-action" disabled={locked || busy || generating} onClick={() => { void generate(); }}>{generating ? text("Generating…", "正在生成…") : generateLabel}</button>
      <button type="submit" className="branch-action" disabled={locked || busy || generating}>{text("Save", "保存")}</button>
      <button type="button" className="branch-action" disabled={busy} onClick={cancel}>{text("Cancel", "取消")}</button>
      {error && <span className="branch-mark-error" role="alert">{error}</span>}
    </form> : <div className="branch-mark-label">
      <button type="button" className="branch-action" title={text("Locate saved point", "定位保存点")} onClick={() => locate(entryId)}><Icon mark /><span className="branch-action-cut">{mark.name}</span></button>
      <details ref={details} className="branch-mark-options" onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }} onKeyDown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.stopPropagation();
        close();
        event.currentTarget.querySelector("summary")?.focus();
      }}>
        <summary className="branch-action" aria-label={text("Manage saved point", "管理保存点")}>···</summary>
        <div className="branch-mark-menu">
          <button type="button" className="branch-action" onClick={() => { close(); locate(entryId); }}>{text("Locate original message", "定位原对话")}</button>
          <button type="button" className="branch-action" disabled={locked} {...guardedWrite(() => { close(); fork(); })}>{text("Branch from here", "从此处分支")}</button>
          <button type="button" className="branch-action" disabled={locked} onClick={() => { close(); setDraft(mark.name); }}>{text("Rename", "重命名")}</button>
          <button type="button" className="branch-action" disabled={locked || busy} onClick={() => {
            close();
            setDraft(mark.name);
            void generate();
          }}>{generateLabel}</button>
          <button type="button" className="branch-action" disabled={locked || busy} onClick={() => { close(); void save(null); }}>{text("Remove saved point", "取消标记")}</button>
        </div>
      </details>
    </div>)}
    <div className="branch-answer-actions">
      {!mark && <button type="button" className="branch-action" disabled={locked || busy} {...guardedWrite(() => { void save(fallback()); })}><Icon mark /><span>{text("Mark position", "标记位置")}</span></button>}
      <button type="button" className="branch-action" disabled={locked} {...guardedWrite(fork)}><Icon /><span>{text("Branch from here", "从此处分支")}</span></button>
    </div>
  </>;
}

/** The active route's divider takes the place of its re-entry link at the same anchor. */
export function BranchTranscriptPaths({ entryId = "" }: { entryId?: string }) {
  const ctx = useContext(BranchContext);
  if (!ctx) return null;
  const next = ctx.next.get(entryId);
  const siblings = ctx.childrenAt.get(entryId);
  if (!next && !siblings?.length) return null;
  const button = (route: BranchRoute, divider: boolean) => {
    const label = <><Icon /><span className="branch-action-cut">{route.name}</span></>;
    if (route.id === ctx.controls.book.current || hiddenBy(ctx.controls.book, route.id)) {
      return <span className="branch-action branch-divider-label">{label}</span>;
    }
    return <button key={route.id} type="button" className="branch-action" disabled={ctx.controls.locked} onClick={() => { void ctx.controls.act({ kind: "switch", id: route.id }); }}>
      {label}{!divider && <span aria-hidden="true">→</span>}
    </button>;
  };
  return <>
    {next?.map((route) => <div key={route.id} className="branch-transcript-divider" data-current={route.id === ctx.controls.book.current}>{button(route, true)}</div>)}
    {!!siblings?.length && <div className="branch-transcript-paths">{siblings.map((route) => button(route, false))}</div>}
  </>;
}
