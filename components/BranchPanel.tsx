"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { branchMenuPosition, branchWires, timeline, layoutBranches, type BranchLayoutRow } from "@/lib/branch-layout";
import { canHide, hiddenBy, trunkFork, type BranchAction, type BranchControls } from "@/lib/branch-routes";
import { branchPanelCopy } from "./branch-panel-copy";
import { EntryLabelIcon } from "./EntryLabel";

const icons = {
  branch: "M6 3v12M18 9a9 9 0 0 1-9 9M15 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6", close: "M5 5l14 14M5 19 19 5",
  mark: "M6 3h12v18l-6-4-6 4z", unmark: "M6 3h12v18l-6-4-6 4zM3 12h18",
  eye: "M2 12Q12 -3 22 12Q12 27 2 12Z M9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0",
  blind: "M3 3l18 18M4 7l-2 5q6 9 14 6M8 6q8-4 14 6l-3 4M9 9a4 4 0 0 0 6 6",
  star: "M12 2l3 7 7 .5-5.4 5 1.6 7L12 18l-6.2 3.5 1.6-7-5.4-5L9 9z",
  pencil: "M4 16 16 4l4 4L8 20l-5 1zM13 7l4 4", magic: "m15 4 5 5L7 22l-5-5Z M14 5l5 5 M6 4V2M5 3H3M19 19v3M17.5 20.5h3",
  yes: "M4 12l5 5L20 6", down: "M6 9l6 6 6-6", right: "M9 6l6 6-6 6", back: "M9 5 3 11l6 6M3 11h12q6 0 6 8",
  trunk: "M12 21V3M6 9l6-6 6 6M12 14q0 4 7 4", reset: "M3 10a9 9 0 1 1 2 8M3 4v6h6",
};
type IconName = keyof typeof icons;
function Icon({ name }: { name: IconName }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><path d={icons[name]} /></svg>;
}

interface Editor { key: string; value: string; busy: boolean }
interface OpenActions { key: string; anchor: HTMLButtonElement }
type HideAction = { kind: "hide"; id: string; value: boolean; after?: string };
interface Undo { action: HideAction; name: string }

export function BranchPanel({ controls, onClose }: { controls: BranchControls; onClose: () => void }) {
  const { locale, t } = useI18n();
  const copy = branchPanelCopy(locale);
  const { book } = controls;
  const titleId = useId();
  const actionsId = useId();
  const [query, setQuery] = useState("");
  const [showMarks, setShowMarks] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [showRounds, setShowRounds] = useState(true);
  const [selection, setSelection] = useState<{ key: string; current: string } | null>(null);
  const [fold, setFold] = useState<{ current: string; keys: ReadonlySet<string> }>(() => ({ current: book.current, keys: new Set() }));
  const [editor, setEditor] = useState<Editor | null>(null);
  const [actions, setActions] = useState<OpenActions | null>(null);
  const [located, setLocated] = useState<string | null>(null);
  const [reflowed, setReflowed] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [error, setError] = useState("");
  const blocked = pending || controls.locked;
  const showLocked = controls.locked && !controls.changing && !pending;
  const panel = useRef<HTMLDivElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const editorInput = useRef<HTMLInputElement>(null);
  const editOrigin = useRef<{ key: string; selector: string } | null>(null);
  const suggestVersion = useRef(0);
  const inFlight = useRef(false);
  const nextFocus = useRef<string | null>(null);
  const label = useMemo(() => (row: Pick<BranchLayoutRow, "kind" | "mark" | "route">) => row.mark ? row.mark.name || row.route.name : (
    row.kind !== "shared" ? row.route.name : row.route.parentId == null ? copy.shared : `${row.route.name} · ${copy.before}`
  ), [copy]);
  const { rows: visible, hiddenCount, markCount } = useMemo(() => layoutBranches(book, {
    query, showMarks, showHidden, folded: fold.current === book.current ? fold.keys : new Set(), label,
  }), [book, query, showMarks, showHidden, fold, label]);
  const rows = useMemo(() => timeline(visible, book), [visible, book]);
  const activeKey = rows.findLast(row => row.route.id === book.current)?.key;
  const picked = selection?.current === book.current ? rows.find(row => row.key === selection.key) : undefined;
  const selected = picked?.route.id ?? book.current;
  const displayedName = (row: BranchLayoutRow) => !showMarks && row.mark ? row.route.name : label(row);
  const { paths, arrows } = useMemo(() => branchWires(rows, selected), [rows, selected]);
  const depth = rows.reduce((max, row) => Math.max(max, row.depth), 0);
  const graphWidth = 28 + depth * 24;
  const color = (lane: number) => `var(--bp-c${lane % 6})`;
  const previous = book.routes.find(({ id }) => id === book.previous);
  const previousHidden = previous && hiddenBy(book, previous.id);
  const openRow = actions && rows.find((row) => row.key === actions.key);
  const editing = editor && rows.some((row) => row.key === editor.key) ? editor : null;
  const editingKey = editing?.key;

  useLayoutEffect(() => {
    const box = panel.current;
    if (!box) return;
    let wanted = 420;
    for (const row of box.querySelectorAll<HTMLElement>(".bp-row")) {
      const title = row.querySelector<HTMLElement>(".bp-name .bp-cut");
      if (!title) continue;
      const extras = [...row.children].filter((el) => !el.matches(".bp-name,.bp-grow"))
        .reduce((sum, el) => sum + (el as HTMLElement).offsetWidth, 0);
      wanted = Math.max(wanted, Number.parseFloat(getComputedStyle(row).paddingLeft) + title.scrollWidth + extras + 56);
    }
    box.style.setProperty("--bp-width", `${Math.min(680, Math.ceil(wanted))}px`);
  }, [rows, showRounds, editingKey]);

  useLayoutEffect(() => {
    const scroll = tree.current;
    if (!scroll) return;
    const row = [...scroll.querySelectorAll<HTMLElement>(".bp-row")].find((element) => element.dataset.node === (reflowed ? `branch:${reflowed}` : activeKey));
    if (!row) return;
    // Avoid scrolling the document or a surrounding chat panel.
    const bounds = scroll.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    if (item.top < bounds.top) scroll.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) scroll.scrollTop += item.bottom - bounds.bottom;
  }, [activeKey, reflowed]);

  // Opening always starts at the newest activity, even on an older branch.
  // Subsequent switches can still reveal the active row without resetting the list.
  useLayoutEffect(() => {
    const scroll = tree.current;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    if (pending || !nextFocus.current) return;
    const target = nextFocus.current === `current:${book.current}` ? activeKey : nextFocus.current;
    const row = [...(tree.current?.querySelectorAll<HTMLElement>(".bp-row") ?? [])].find((element) => element.dataset.node === target);
    nextFocus.current = null;
    row?.querySelector<HTMLButtonElement>(".bp-name")?.focus({ preventScroll: true });
  }, [activeKey, reflowed, pending, book]);

  useLayoutEffect(() => {
    if (!editingKey) return;
    editorInput.current?.focus({ preventScroll: true });
    editorInput.current?.select();
  }, [editingKey]);

  useLayoutEffect(() => {
    const menu = popup.current;
    const box = panel.current;
    if (!box || !menu || !actions || !openRow) return;
    const { anchor } = actions;
    const close = () => setActions(null);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !anchor.contains(event.target)) close();
    };
    const visual = window.visualViewport;
    const viewport = {
      left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0,
      width: visual?.width ?? document.documentElement.clientWidth,
      height: visual?.height ?? document.documentElement.clientHeight,
    };
    menu.style.maxWidth = `${Math.max(0, Math.min(280, viewport.width - 10))}px`;
    menu.style.maxHeight = `${Math.max(0, viewport.height - 10)}px`;
    const size = { width: menu.offsetWidth, height: menu.offsetHeight };
    const position = branchMenuPosition(anchor.getBoundingClientRect(), size, viewport);
    // Relative to the panel so the host's opening translation doesn't turn fixed
    // viewport coordinates into offsets from the animated host.
    const origin = box.getBoundingClientRect();
    menu.style.left = `${position.left - origin.left}px`;
    menu.style.top = `${position.top - origin.top}px`;
    (menu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu).focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", close);
    visual?.addEventListener("resize", close);
    visual?.addEventListener("scroll", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", close);
      visual?.removeEventListener("resize", close);
      visual?.removeEventListener("scroll", close);
    };
  }, [actions, openRow]);

  useEffect(() => {
    if (!undo) return;
    const timeout = window.setTimeout(() => setUndo(null), 4500);
    return () => window.clearTimeout(timeout);
  }, [undo]);

  function closeActions(restoreFocus = false) {
    if (restoreFocus) actions?.anchor.focus({ preventScroll: true });
    setActions(null);
  }
  function closeEditor(restoreFocus = false) {
    suggestVersion.current++;
    setEditor(null);
    const origin = editOrigin.current;
    if (restoreFocus && origin) requestAnimationFrame(() => {
      const row = [...(tree.current?.querySelectorAll<HTMLElement>(".bp-row") ?? [])].find((element) => element.dataset.node === origin.key);
      row?.querySelector<HTMLButtonElement>(origin.selector)?.focus({ preventScroll: true });
    });
  }
  function toggle(key: string) {
    setFold((state) => {
      const keys = new Set(state.current === book.current ? state.keys : []);
      if (keys.has(key)) keys.delete(key); else keys.add(key);
      return { current: book.current, keys };
    });
  }
  async function act(action: BranchAction) {
    if (controls.locked || inFlight.current) return false;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const ok = await controls.act(action);
      if (!ok) setError(copy.failed);
      return ok;
    } catch {
      setError(copy.failed);
      return false;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  async function hide(action: HideAction, name: string) {
    closeActions(true);
    if (await act(action)) {
      closeEditor();
      setUndo({ action: { ...action, value: !action.value }, name });
    }
  }
  async function changeTrunk(id: string) {
    closeActions(true);
    if (await act({ kind: "trunk", id })) {
      setUndo(null);
      closeEditor();
      setQuery("");
      setFold({ current: book.current, keys: new Set() });
      nextFocus.current = `branch:${id}`;
      setReflowed(id);
    }
  }
  function switchTo(id: string) {
    if (id === book.current || blocked) return;
    setSelection(null);
    setLocated(null);
    setReflowed(null);
    closeEditor();
    nextFocus.current = `current:${id}`;
    void act({ kind: "switch", id });
  }
  function locate(entryId: string) {
    if (blocked) return;
    closeActions(true);
    setReflowed(null);
    setLocated(entryId);
    controls.locate(entryId);
  }
  async function suggest(row: BranchLayoutRow, initial?: string) {
    if (blocked || (!row.mark && !row.route.turns.length)) return;
    const version = ++suggestVersion.current;
    const value = initial ?? (editor?.key === row.key ? editor.value : label(row));
    setEditor({ key: row.key, value, busy: true });
    setError("");
    let result = "";
    try {
      result = (await controls.suggest(row.mark?.entryId ?? row.route.id)).trim().replace(/[\r\n]+/g, " ").slice(0, 60);
    } catch { /* Handled below; keep any typed name intact. */ }
    if (suggestVersion.current !== version) return;
    if (!result) setError(copy.noSuggestion);
    setEditor((current) => current?.key === row.key ? { ...current, busy: false, value: result || current.value } : current);
    if (result) requestAnimationFrame(() => editorInput.current?.select());
  }
  function begin(row: BranchLayoutRow, origin: HTMLButtonElement, generate = false) {
    closeActions();
    editOrigin.current = { key: row.key, selector: origin.classList.contains("bp-pencil") ? ".bp-pencil" : ".bp-dots" };
    const value = row.automatic ? "" : label(row);
    if (generate) void suggest(row, value);
    else { suggestVersion.current++; setEditor({ key: row.key, value, busy: false }); }
  }
  function nameAction(row: BranchLayoutRow) {
    setSelection({ key: row.key, current: book.current });
  }

  function actionButtons(row: BranchLayoutRow): ReactNode {
    if (!actions) return null;
    const { anchor } = actions;
    const { id, name, star, turns } = row.route;
    const mark = row.mark;
    const command = (icon: IconName, title: string, run: () => void, disabled = false, className?: string, hint = title) => (
      <button type="button" disabled={blocked || disabled} className={className} title={hint} onClick={run}><Icon name={icon} />{title}</button>
    );
    if (mark) return <>
      {command("search", copy.locate, () => locate(mark.entryId))}
      {command("branch", copy.create, async () => {
        closeActions(true);
        if (await act({ kind: "create", entryId: mark.entryId })) { setQuery(""); setLocated(null); closeEditor(); }
      })}
      {command("pencil", row.automatic ? copy.add : copy.rename, () => begin(row, anchor))}
      {!row.automatic && command("magic", copy.suggestMark, () => begin(row, anchor, true))}
      {!row.automatic && command("unmark", copy.unmark, () => { closeActions(true); void act({ kind: "mark", entryId: mark.entryId, name: null }); }, false, "bp-divider")}
    </>;
    const target = row.hiddenBy ?? id;
    const after = trunkFork(book, target) ?? undefined;
    const targetName = book.routes.find((item) => item.id === target)?.name ?? name;
    const hideLabel = row.hiddenBy ? target === id ? copy.restore : copy.restoreParent
      : after ? copy.hideTail : book.routes.some((item) => item.parentId === id) ? copy.hideTree : copy.hide;
    const protect = !row.hiddenBy && !canHide(book, target);
    const root = book.routes.find((item) => item.parentId == null);
    const reset = id === book.trunk || id === root?.id;
    return <>
      {!row.hiddenBy && <>
        {id !== book.current && command("branch", copy.go, () => { closeActions(); switchTo(id); })}
        {command("pencil", copy.rename, () => begin(row, anchor))}
        {command("magic", copy.suggest, () => begin(row, anchor, true), !turns.length, undefined, turns.length ? copy.suggest : copy.noTurns)}
        {command("star", star ? copy.unstar : copy.star, () => { closeActions(true); void act({ kind: "star", id, value: !star }); }, false, star ? "bp-gold" : undefined)}
        {root && !(id === root.id && id === book.trunk) && command(reset ? "reset" : "trunk", reset ? copy.resetTrunk : copy.setTrunk,
          () => void changeTrunk(reset ? root.id : id), false, "bp-divider")}
      </>}
      {command(row.hiddenBy ? "eye" : "blind", hideLabel, () => void hide({ kind: "hide", id: target, value: !row.hiddenBy, after },
        after ? `${targetName} · ${copy.tail}` : targetName), protect, row.hiddenBy ? undefined : "bp-divider",
      protect ? id === book.trunk ? copy.protectTrunk : copy.protectCurrent : hideLabel)}
    </>;
  }

  return <div ref={panel} className="branch-panel" role="region" aria-labelledby={titleId} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (actions) closeActions(true);
    else if (editing) closeEditor(true);
    else onClose();
  }}>
    <div className="bp-head">
      <b id={titleId}><Icon name="branch" />{copy.branches}<small>{book.routes.length - (showHidden ? 0 : hiddenCount)}</small></b>
      <span className="bp-grow" />
      <button type="button" className="bp-switch" aria-pressed={showRounds} aria-label={showRounds ? copy.hideRounds : copy.showRounds} title={showRounds ? copy.hideRounds : copy.showRounds} onClick={() => setShowRounds(!showRounds)}>#</button>
      <button type="button" className="bp-switch" aria-pressed={showMarks} aria-label={showMarks ? copy.hidePins : copy.showPins} title={showMarks ? copy.hidePins : copy.showPins} onClick={() => { closeEditor(); setShowMarks(!showMarks); }}><Icon name="mark" />{markCount}</button>
      <button type="button" className="bp-switch" aria-pressed={showHidden} aria-label={showHidden ? copy.hideHidden : copy.showHidden} title={showHidden ? copy.hideHidden : copy.showHidden} onClick={() => { closeEditor(); setShowHidden(!showHidden); }}><Icon name={showHidden ? "eye" : "blind"} />{hiddenCount}</button>
      <button type="button" title={copy.close} aria-label={copy.close} onClick={onClose}><Icon name="close" /></button>
    </div>
    <label className="bp-search"><Icon name="search" /><input type="search" value={query} aria-label={showMarks ? copy.searchMarks : copy.search} placeholder={showMarks ? copy.searchMarks : copy.search}
      onChange={(event) => { closeEditor(); closeActions(); setQuery(event.currentTarget.value); }} /></label>
    {error && <div className="bp-notice" role="status">{error}</div>}
    <div className="bp-tree" ref={tree} onScroll={() => closeActions()}>
      {rows.length === 0 ? <div className="bp-notice">{copy.empty}</div> : <div className="bp-routes" style={{ "--bp-depth": depth } as CSSProperties}>
        <svg className="bp-wires" viewBox={`0 0 ${graphWidth} ${rows.length * 40}`} preserveAspectRatio="none" aria-hidden="true">
          {paths.map(({ lane, d, active, faint }, i) =>
            <path key={i} stroke={color(lane)} className={active ? "bp-wire-active" : faint ? "bp-faint" : "bp-wire"} d={d} />)}
          {arrows.map((d,i) => <path key={i} className="bp-handoff" d={d} />)}
        </svg>
        {rows.map((row) => {
          const { route, mark, kind, key } = row;
          const name = displayedName(row);
          const shared = kind === "shared";
          const active = key === activeKey;
          const ghost = !!row.hiddenBy;
          const starred = route.star;
          const starLabel = starred ? copy.unstar : copy.star;
          const expand = `${row.expanded ? copy.collapse : copy.expand}: ${name}`;
          const readOnly = ghost || blocked;
          const renameLabel = `${row.automatic ? copy.add : copy.rename}: ${name}`;
          const manage = `${copy.manage}: ${name}`;
          const isEditing = editing?.key === key;
          return <div key={key} data-node={key} style={{ "--bp-d": row.depth, "--bp-color": color(row.depth) } as CSSProperties}
            className={["bp-row", shared && "bp-shared", active && "bp-active", mark && "bp-point", row.forks && "bp-fork", picked === row && "bp-picked", ghost && "bp-ghost", mark?.entryId === located && mark && "bp-located", reflowed === route.id && !shared && !mark && "bp-reflowed"].filter(Boolean).join(" ")}
            onDoubleClick={(event) => {
              if (isEditing || readOnly) return;
              if (event.target instanceof Element && event.target.closest("button:not(.bp-name),input,form")) return;
              if (row.entryId) locate(row.entryId);
              else if (!hiddenBy(book, route.id)) switchTo(route.id);
            }}
            onClick={(event) => { if (!isEditing && event.target instanceof Element && !event.target.closest("button,input,form")) nameAction(row); }}>
            <span className="bp-junction" aria-hidden="true">{mark && showMarks && !row.automatic && !active ? <Icon name="mark" /> : <span />}</span>
            {isEditing ? <form className="bp-rename" onSubmit={async (event) => {
              event.preventDefault();
              const value = editing.value.trim();
              if (!value || blocked) return;
              if (await act(mark ? { kind: "mark", entryId: mark.entryId, name: value } : { kind: "rename", id: route.id, name: value })) closeEditor(true);
            }}>
              <input ref={editorInput} aria-label={mark ? copy.markName : copy.branchName} aria-busy={editing.busy} value={editing.value} required maxLength={60} disabled={blocked}
                onChange={(event) => { suggestVersion.current++; setEditor({ ...editing, busy: false, value: event.currentTarget.value }); }} />
              {!row.automatic && <button type="button" className={editing.busy ? "bp-busy" : undefined} aria-label={mark ? copy.suggestMark : copy.suggest} title={!mark && !route.turns.length ? copy.noTurns : mark ? copy.suggestMark : copy.suggest} disabled={blocked || editing.busy || (!mark && !route.turns.length)} onClick={() => void suggest(row)}><Icon name="magic" /></button>}
              <button type="submit" aria-label={copy.save} title={copy.save} disabled={blocked || !editing.value.trim()}><Icon name="yes" /></button>
              <button type="button" aria-label={copy.cancel} title={copy.cancel} disabled={pending} onClick={() => closeEditor(true)}><Icon name="close" /></button>
            </form> : <>
              <button type="button" className="bp-name" disabled={readOnly} title={ghost ? copy.restoreFirst : name}
                aria-pressed={picked === row} aria-current={active ? "true" : undefined} onClick={() => nameAction(row)}>
                <span className="bp-cut">{name}</span>
                {row.forks && <small>{copy.fork}{row.forks > 1 && ` ×${row.forks}`}</small>}
                {row.handoff && <small className="bp-gift">{copy.handoff}</small>}
              </button>
              {!!row.entryLabels?.length && <span className="bp-entry-labels" data-entry-label="">
                {row.entryLabels.map((text, index) => <span key={index} className="bp-entry-label" title={t("chat.entryLabel", { label: text })}>
                  <EntryLabelIcon size={11} /><span className="bp-cut" dir="auto">{text}</span>
                </span>)}
              </span>}
              {!shared && !mark && !ghost && !row.resumed && <button type="button" className={`bp-favorite ${starred ? "bp-gold" : ""}`} aria-pressed={starred} title={starLabel} aria-label={`${starLabel}: ${name}`} disabled={blocked} onClick={() => void act({ kind: "star", id: route.id, value: !starred })}><Icon name="star" /></button>}
              {row.expandable && <button type="button" className="bp-disclose" title={expand} aria-label={expand} aria-expanded={row.expanded} disabled={!!query.trim()} onClick={() => toggle(key)}><Icon name={row.expanded ? "down" : "right"} /></button>}
              <span className="bp-grow" />
              {ghost && <span className="bp-ghost-tag"><Icon name="blind" />{!mark && row.hiddenBy === route.id && copy.hidden}</span>}
              {showRounds && !mark && row.count > 0 && <span className="bp-rounds">{copy.rounds(row.count)}</span>}
              {!shared && !mark && !row.resumed && route.id === book.trunk && <span className="bp-spine">{copy.trunk}</span>}
              {active && <span className="bp-badge">{copy.current}</span>}
              {!shared && !ghost && !row.resumed && <button type="button" className="bp-pencil" aria-label={renameLabel} title={renameLabel} disabled={blocked} onClick={(event) => begin(row, event.currentTarget)}><Icon name="pencil" /></button>}
              {!shared && !(mark && ghost) && <button type="button" className="bp-dots" aria-label={manage} title={manage} aria-expanded={openRow?.key === key}
                aria-controls={openRow?.key === key ? actionsId : undefined} disabled={blocked} onClick={(event) => setActions(openRow?.key === key ? null : { key, anchor: event.currentTarget })}>···</button>}
            </>}
          </div>;
        })}
      </div>}
    </div>
    <div className={`bp-foot${showLocked ? " bp-foot-locked" : ""}`}>
      <button type="button" disabled={blocked || !previous || previous.id === book.current || !!previousHidden} onClick={() => { if (previous) switchTo(previous.id); }}>
      <Icon name="back" />{copy.previous}<span className="bp-cut">{previousHidden ? copy.hidden : previous?.name ?? copy.none}</span>
      </button>
      {picked && !picked.hiddenBy && (picked.mark || !hiddenBy(book, picked.route.id)) && !blocked && <button type="button" className="bp-go" title={picked.route.name} onClick={() => {
        if (picked.mark) locate(picked.mark.entryId);
        else switchTo(picked.route.id);
      }} disabled={!picked.mark && picked.route.id === book.current}>
        {picked.mark ? copy.locate : picked.route.id === book.current ? copy.current : copy.go}
        <span dir="auto">{picked.route.name}</span>
      </button>}
      {showLocked && <span className="bp-lock-status bp-cut" role="status" title={copy.locked}>{copy.locked}</span>}
    </div>
    {undo && (trunkFork(book, undo.action.id) ?? undefined) === undo.action.after && <div className="bp-undo"><span className="bp-cut" role="status">{undo.action.value ? copy.didRestore : copy.didHide} · {undo.name}</span>
      <button type="button" disabled={blocked || (undo.action.value && !canHide(book, undo.action.id))} onClick={async () => {
        if (await act(undo.action)) setUndo(null);
      }}>{copy.undo}</button></div>}
    {openRow && <div className="bp-actions" id={actionsId} ref={popup} role="group" aria-label={`${copy.manage}: ${label(openRow)}`} tabIndex={-1}>{actionButtons(openRow)}</div>}
  </div>;
}
