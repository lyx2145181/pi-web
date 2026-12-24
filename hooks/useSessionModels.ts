import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { agentStatusUrl, sendAgentCommand } from "@/lib/agent-client";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import { clampThinkingLevel } from "@/lib/thinking-levels";
import type { NoticeType } from "@/lib/notice-queue";

// The model and reasoning level of a chat, as its selectors show and change them: the
// folder's model list (with pi's `enabledModels` scope and the "all" list behind it), a
// fresh composer's picks and the defaults it starts from, an open session's live model,
// a switch in flight, and the saved defaults the selectors' star writes. useAgentSession
// owns the session; it tells this hook what a session read or start found
// (`applyLiveState`, `applySessionRead`, `applyNewSessionStartState`), and reads the
// composer's picks (`newSessionModelOverrideRef`, `thinkingLevelOverrideRef`) to start one.

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ConcreteThinkingLevel = Exclude<ThinkingLevelOption, "auto">;

/**
 * What a fresh composer was told to use instead of the automatic choice. The
 * bar above it moves the composer to another folder by remounting it; these
 * go along with the draft. (The tool preset needs no carrying: a pick is the
 * browser's preference, which every fresh composer starts from.)
 */
export interface NewSessionChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: ConcreteThinkingLevel | null;
}

function asConcreteThinkingLevel(value?: string | null): ConcreteThinkingLevel | null {
  if (!value || value === "auto") return null;
  return value as ConcreteThinkingLevel;
}

export type SelectedModel = { provider: string; modelId: string };
export type ModelEntry = { id: string; name: string; provider: string; providerName: string };
export type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  defaultThinkingLevel?: string | null;
  savedDefaultThinkingLevel?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
  isScoped?: boolean;
  /** The asked folder is gone and the list came from the repo its worktree branched from (#1891). */
  missingCwd?: string;
};

// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
// A selector refresh is bounded and does not hold the control locked.
const LIVE_STATE_READ_TIMEOUT_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** What a session's live state says of its model. */
interface LiveModelState {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

export interface SessionModelsOptions {
  isNew: boolean;
  session: { id: string; cwd: string } | null | undefined;
  newSessionCwd: string | null | undefined;
  /** The session as last read: its model, reasoning level, and whether it has messages yet. */
  context: { model?: SelectedModel | null; thinkingLevel?: string; messageCount: number } | undefined;
  initialChoices: NewSessionChoices | null;
  modelsRefreshKey: number | undefined;
  onNewSessionChoicesChange: ((choices: NewSessionChoices) => void) | undefined;
  addNotice: (notice: { id?: string; message: string; type?: NoticeType }) => void;
  // The session's own state, which a switch reads and waits on.
  sessionIdRef: MutableRefObject<string | null>;
  ensuringNewSessionRef: MutableRefObject<Promise<string | null> | null>;
  agentRunningRef: MutableRefObject<boolean>;
  bashRunningRef: MutableRefObject<boolean>;
  sessionHookMountedRef: MutableRefObject<boolean>;
  /** useAgentSession's loadSession, defined after this hook runs. */
  loadSessionRef: MutableRefObject<(sid: string, showLoading?: boolean, includeState?: boolean, options?: { fresh?: boolean }) => Promise<unknown>>;
}

export function useSessionModels(options: SessionModelsOptions) {
  const {
    isNew, session, newSessionCwd, context, initialChoices, modelsRefreshKey, onNewSessionChoicesChange, addNotice,
    sessionIdRef, ensuringNewSessionRef, agentRunningRef, bashRunningRef, sessionHookMountedRef, loadSessionRef,
  } = options;

  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  // Whether a load has answered, so an empty list before it is not read as "no models".
  const [modelsListed, setModelsListed] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  // The session's or composer's folder, once a route said it no longer exists (#1422).
  // Kept apart by source: a model list read from a removed worktree's main repo
  // succeeds, and must not clear what a refused prompt reported.
  const [modelsMissingCwd, setModelsMissingCwd] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [isModelScopeActive, setIsModelScopeActive] = useState(false);
  // Every available model, fetched only when the selector switches to "all" or the
  // shown model is outside the scope; null until then and after each loadModels.
  const [allModelList, setAllModelList] = useState<ModelEntry[] | null>(null);
  const allModelsLoadRef = useRef<object | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(() => initialChoices?.model ?? null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ConcreteThinkingLevel | null>(() => initialChoices?.thinkingLevel ?? null);
  const [newSessionDefaultThinkingLevel, setNewSessionDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  // The same, for a switch back to automatic to send once a pending start has answered.
  const newSessionDefaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const setDefaultThinkingLevel = useCallback((level: ConcreteThinkingLevel | null) => {
    newSessionDefaultThinkingLevelRef.current = level;
    setNewSessionDefaultThinkingLevel(level);
  }, []);
  const [savedDefaultThinkingLevel, setSavedDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentThinkingOverride, setCurrentThinkingOverride] = useState<ConcreteThinkingLevel | null>(null);
  const [liveThinkingLevel, setLiveThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [liveModel, setLiveModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(initialChoices?.model ?? null);
  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(initialChoices?.thinkingLevel ?? null);
  const thinkingLevelPinsRef = useRef<Record<string, string>>({});
  const defaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const freshModelWriteRef = useRef<Promise<boolean> | null>(null);

  useEffect(() => {
    if (isNew) onNewSessionChoicesChange?.({ model: newSessionModel, thinkingLevel: newSessionThinkingLevel });
  }, [isNew, newSessionModel, newSessionThinkingLevel, onNewSessionChoicesChange]);

  const currentModel = currentModelOverride ?? liveModel ?? context?.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (context?.messageCount === 0 ? newSessionDefaultModel : null);
  const contextThinkingLevel = asConcreteThinkingLevel(
    context?.thinkingLevel && context.thinkingLevel !== "off"
      ? context.thinkingLevel
      : null,
  );
  const currentThinkingLevel = currentThinkingOverride ?? liveThinkingLevel ?? contextThinkingLevel;
  // A level the session has yet to start with shows as pi will run it on the shown
  // model: a level the model does not offer (a `null` in its thinkingLevelMap) moves to
  // the nearest it does (#1986). A live session's level is already pi's.
  const displayModelLevels = displayModel
    ? modelThinkingLevels[`${displayModel.provider}:${displayModel.modelId}`]
    : undefined;
  const startingThinkingLevel = (level: ConcreteThinkingLevel | null) =>
    level && displayModelLevels ? clampThinkingLevel(level, displayModelLevels) : level;
  const displayThinkingLevel = isNew
    ? startingThinkingLevel(newSessionThinkingLevel ?? newSessionDefaultThinkingLevel)
    : currentThinkingLevel ?? (context?.messageCount === 0 ? startingThinkingLevel(newSessionDefaultThinkingLevel) : null);

  const liveStateReadSeqRef = useRef(0);
  const liveStateAppliedSeqRef = useRef(0);
  const beginLiveStateRead = useCallback(() => ++liveStateReadSeqRef.current, []);
  // A direct write outranks any previously issued read. This ordering applies
  // only to the model and level, not to queue, compaction or run state.
  const claimLiveStateWrite = useCallback(() => {
    liveStateAppliedSeqRef.current = liveStateReadSeqRef.current;
  }, []);
  const applyLiveState = useCallback((seq: number, state?: LiveModelState) => {
    if (seq <= liveStateAppliedSeqRef.current) return false;
    liveStateAppliedSeqRef.current = seq;
    setLiveModel(state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null);
    if (state?.thinkingLevel !== undefined) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
    }
    return true;
  }, []);

  /**
   * A session read was applied: a pending switch keeps its model; without live
   * state the history can supply the level, but never undo a newer live write.
   */
  const applySessionRead = useCallback((seq: number, readThinkingLevel: string | null | undefined) => {
    setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
    if (seq <= liveStateAppliedSeqRef.current) return;
    setCurrentThinkingOverride(null);
    if (readThinkingLevel && readThinkingLevel !== "off") {
      liveStateAppliedSeqRef.current = seq;
      setLiveThinkingLevel(asConcreteThinkingLevel(readThinkingLevel));
    }
  }, []);

  // The model and reasoning level a fresh composer's session started with, unless the user
  // picked others since `selectedModel` / `selectedThinkingLevel` were read.
  const applyNewSessionStartState = useCallback((
    state: { model?: SelectedModel | null; thinkingLevel?: string },
    selectedModel: SelectedModel | null,
    selectedThinkingLevel: ConcreteThinkingLevel | null,
  ) => {
    if (state.model && newSessionModelOverrideRef.current === selectedModel) {
      setPendingModel(state.model);
      if (!selectedModel) setNewSessionDefaultModel(state.model);
    }
    if (state.thinkingLevel && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      if (!selectedThinkingLevel) {
        setDefaultThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      }
    }
  }, [setDefaultThinkingLevel]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      claimLiveStateWrite();
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      // The new model's automatic level, which a pick hides until it goes back to automatic.
      setDefaultThinkingLevel(
        asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]) ?? defaultThinkingLevelRef.current,
      );
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      // A session already started behind the composer (a `/` menu, the System panel) runs the
      // level a start with these picks would: pi's set_model takes the new model's own level or
      // the default instead, while the composer still showed the pick (#1986).
      const stillShown = () => sessionHookMountedRef.current && sessionIdRef.current === sid
        && newSessionModelOverrideRef.current === selectedModel;
      // `set_model` can wait for a catalog refresh. Don't let an earlier switch
      // finish after a later selection and become the session's actual model.
      const previous = freshModelWriteRef.current;
      const write = (async () => {
        if (previous) await previous;
        if (!stillShown()) return false;
        try {
          await sendAgentCommand(sid, { type: "set_model", provider, modelId });
          if (!stillShown()) return false;
          claimLiveStateWrite();
          // Read once pi has switched: a level picked meanwhile may have reached it first.
          const pickedLevel = thinkingLevelOverrideRef.current;
          const startLevel = pickedLevel ?? asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]);
          if (startLevel) {
            await sendAgentCommand(sid, { type: "set_thinking_level", level: startLevel });
            if (stillShown() && thinkingLevelOverrideRef.current === pickedLevel) claimLiveStateWrite();
            return false;
          }
          return true;
        } catch (e) {
          console.error("Failed to set model:", e);
          return false;
        }
      })();
      freshModelWriteRef.current = write;
      const readAutomaticLevel = await write;
      if (freshModelWriteRef.current === write) freshModelWriteRef.current = null;
      if (readAutomaticLevel && stillShown() && thinkingLevelOverrideRef.current === null) {
        // Without a pick or pin, show the level pi took. This read must not
        // block another switch or undo a newer model or thinking change.
        const seq = beginLiveStateRead();
        const res = await fetch(agentStatusUrl(sid), { signal: AbortSignal.timeout(LIVE_STATE_READ_TIMEOUT_MS) }).catch(() => null);
        const d = res?.ok ? await res.json().catch(() => null) as { state?: LiveModelState } | null : null;
        const level = asConcreteThinkingLevel(d?.state?.thinkingLevel);
        if (level && stillShown() && thinkingLevelOverrideRef.current === null && applyLiveState(seq, d?.state)) {
          setDefaultThinkingLevel(level);
        }
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    claimLiveStateWrite();
    setCurrentModelOverride(target);
    setModelSwitching(true);
    // A switch during a run applies from the run's next model request, as the
    // reasoning level does. Reading the file then would swap the run's messages
    // under the stream, so take the model and level from the live state; the
    // run's end reads the file.
    const midRun = agentRunningRef.current || bashRunningRef.current;
    // A bounded refresh of the model and level the run's next request uses. It
    // applies only while nothing newer wrote them (`applyLiveState`): an older
    // reconcile poll that answers late cannot put the previous model back, and
    // a level picked after Stop wins over it. The switch's own control state is
    // released before this read starts, so a hung one cannot lock the selector.
    const syncLiveState = async () => {
      const liveSeq = beginLiveStateRead();
      const res = await fetch(agentStatusUrl(sid), { signal: AbortSignal.timeout(LIVE_STATE_READ_TIMEOUT_MS) }).catch(() => null);
      const d = res?.ok ? await res.json().catch(() => null) as { state?: LiveModelState } | null : null;
      if (!d?.state || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      applyLiveState(liveSeq, d.state);
    };
    let switched = false;
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string }>(sid, { type: "set_model", provider, modelId });
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      setLiveModel({ provider: selected.provider, modelId: selected.id });
      claimLiveStateWrite();
      switched = true;
    } catch (e) {
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      console.error("Failed to set model:", e);
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      // The selector is usable again once the switch itself settled: a slow or
      // hung refresh must not keep it locked.
      modelSwitchPendingRef.current = false;
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) claimLiveStateWrite();
      setModelSwitching(false);
    }
    if (midRun) {
      if (switched) setCurrentModelOverride(null);
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the server settle the displayed model.
      await syncLiveState();
    } else if (switched) {
      // Pi persists model_change synchronously. Read after the command instead
      // of joining a summary that may have captured the previous selection.
      await loadSessionRef.current(sid, false, false, { fresh: true });
    } else {
      await loadSessionRef.current(sid, false, true, { fresh: true });
    }
  }, [addNotice, applyLiveState, beginLiveStateRead, claimLiveStateWrite, currentModelOverride, isNew, loadSessionRef, agentRunningRef, bashRunningRef, ensuringNewSessionRef, sessionHookMountedRef, sessionIdRef, setDefaultThinkingLevel]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    let d: ModelsResponse;
    let cwdGone: string | null = null;
    try {
      const res = await fetch(modelsUrl, signal ? { signal } : undefined);
      if (!res.ok) {
        let detail = "";
        try {
          const body: unknown = await res.json();
          if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
            detail = body.error;
          }
          cwdGone = missingCwdFromBody(body);
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") throw e;
          // Non-JSON error responses fall back to the HTTP status.
        }
        throw new Error(detail || `Failed to load models (HTTP ${res.status})`);
      }
      d = await res.json() as ModelsResponse;
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        // A moved or deleted project folder is not a model problem (#1422).
        setModelsMissingCwd(cwdGone);
        setModelError(cwdGone ? null : e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    setModelsMissingCwd(typeof d.missingCwd === "string" && d.missingCwd ? d.missingCwd : null);
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setIsModelScopeActive(Boolean(d.isScoped));
    // The maps below replace the ones loadAllModels merged into: load that list again.
    setAllModelList(null);
    allModelsLoadRef.current = null;
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    setModelsListed(true);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    thinkingLevelPinsRef.current = d.thinkingLevelPins ?? {};
    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);
    setSavedDefaultThinkingLevel(asConcreteThinkingLevel(d.savedDefaultThinkingLevel));
    if (isNew && !sessionIdRef.current) {
      // A picked model this folder does not offer (one carried over from the
      // composer this one replaced, or since scoped out) goes back to automatic.
      // An empty list offers nothing to compare with (a failed load answers
      // with one): the pick stays. An active scope does not wipe out an
      // intentionally selected unscoped model.
      const picked = newSessionModelOverrideRef.current;
      const kept = picked && (nextModelList.length === 0
        || Boolean(d.isScoped)
        || nextModelList.some((m) => m.provider === picked.provider && m.id === picked.modelId));
      if (picked && !kept) {
        newSessionModelOverrideRef.current = null;
        setNewSessionModel(null);
      }
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const startModel = kept ? picked : displayDefaultModel && { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id };
      const pinned = startModel && d.thinkingLevelPins?.[`${startModel.provider}/${startModel.modelId}`];
      setDefaultThinkingLevel(asConcreteThinkingLevel(pinned) ?? defaultThinkingLevelRef.current);
    }
  }, [isNew, newSessionCwd, session?.cwd, sessionIdRef, setDefaultThinkingLevel]);

  // pi's /model "all" scope: names and reasoning levels of models outside
  // `enabledModels` join the maps, so a picked unscoped model shows them too.
  const loadAllModels = useCallback(() => {
    if (allModelsLoadRef.current) return;
    const load = {};
    allModelsLoadRef.current = load;
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    fetch(`/api/models?scope=all${modelCwd ? `&cwd=${encodeURIComponent(modelCwd)}` : ""}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load models (HTTP ${res.status})`);
        const d = await res.json() as ModelsResponse;
        if (allModelsLoadRef.current !== load) return;
        setModelNames((prev) => ({ ...d.models, ...prev }));
        setModelThinkingLevels((prev) => ({ ...d.thinkingLevels, ...prev }));
        setModelThinkingLevelMaps((prev) => ({ ...d.thinkingLevelMaps, ...prev }));
        setAllModelList(d.modelList ?? []);
      })
      .catch((e) => {
        if (allModelsLoadRef.current !== load) return;
        allModelsLoadRef.current = null;
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [addNotice, newSessionCwd, session?.cwd]);

  useEffect(() => {
    if (!isModelScopeActive || !displayModel || allModelList) return;
    if (modelList.some((m) => m.provider === displayModel.provider && m.id === displayModel.modelId)) return;
    loadAllModels();
  }, [allModelList, displayModel, isModelScopeActive, loadAllModels, modelList]);

  // Picking a model or reasoning level is session-scoped, as in the TUI. The
  // selectors' star is the explicit Ctrl+S equivalent: it saves the global
  // default new sessions start with and also selects it for this chat.
  const saveDefaultPreferences = useCallback(async (
    edit: { provider: string; modelId: string } | { thinkingLevel: ConcreteThinkingLevel },
  ) => {
    const cwd = newSessionCwd ?? session?.cwd;
    const res = await fetch("/api/models/default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cwd ? { cwd } : {}), ...edit }),
    });
    if (res.ok) return;
    let detail = "";
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") detail = body.error;
    } catch {
      // Non-JSON error responses fall back to the HTTP status.
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }, [newSessionCwd, session?.cwd]);

  const reloadModelsQuietly = useCallback(() => {
    // The star already updated the marker; a failed refresh keeps the old list.
    loadModels().catch(() => {});
  }, [loadModels]);

  const handleSetDefaultModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await saveDefaultPreferences({ provider, modelId });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default model: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default model: ${provider}/${modelId}` });
    setNewSessionDefaultModel({ provider, modelId });
    if (displayModel?.provider !== provider || displayModel?.modelId !== modelId) {
      await handleModelChange(provider, modelId);
    }
    reloadModelsQuietly();
  }, [addNotice, displayModel, handleModelChange, reloadModelsQuietly, saveDefaultPreferences]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    if (level === "auto") {
      claimLiveStateWrite();
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setCurrentThinkingOverride(null);
      if (!isNew) return;
      // A session already started behind the composer still runs the earlier pick: it gets the
      // automatic level the composer now shows, as a start without a pick would (#1986).
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const automatic = newSessionDefaultThinkingLevelRef.current;
      if (!sid || !automatic || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || thinkingLevelOverrideRef.current !== null) return;
      try {
        await sendAgentCommand(sid, { type: "set_thinking_level", level: automatic });
        if (sessionHookMountedRef.current && sessionIdRef.current === sid && thinkingLevelOverrideRef.current === null) {
          claimLiveStateWrite();
        }
      } catch (e) {
        console.error("Failed to set thinking level:", e);
      }
      return;
    }
    if (isNew) {
      claimLiveStateWrite();
      thinkingLevelOverrideRef.current = level;
      setNewSessionThinkingLevel(level);
    } else {
      claimLiveStateWrite();
      setCurrentThinkingOverride(level);
    }
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    const stillCurrent = () => sessionHookMountedRef.current && sessionIdRef.current === sid
      && (!isNew || thinkingLevelOverrideRef.current === level);
    if (!sid || !stillCurrent()) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      if (stillCurrent()) {
        claimLiveStateWrite();
        setLiveThinkingLevel(level);
        setCurrentThinkingOverride(null);
      }
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      if (stillCurrent()) setCurrentThinkingOverride(null);
    }
  }, [claimLiveStateWrite, isNew, ensuringNewSessionRef, sessionHookMountedRef, sessionIdRef]);

  const handleSetDefaultThinkingLevel = useCallback(async (level: ConcreteThinkingLevel) => {
    try {
      await saveDefaultPreferences({ thinkingLevel: level });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default reasoning level: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default reasoning level: ${level}` });
    setSavedDefaultThinkingLevel(level);
    if (displayThinkingLevel !== level) await handleThinkingLevelChange(level);
    reloadModelsQuietly();
  }, [addNotice, displayThinkingLevel, handleThinkingLevelChange, reloadModelsQuietly, saveDefaultPreferences]);

  // Load the model list with bounded retries; loadModels exposes each failure.
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  return {
    modelNames, modelList, modelsListed, modelError, modelsMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList,
    modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, newSessionThinkingLevel,
    newSessionDefaultModel, savedDefaultThinkingLevel, currentModel, displayModel, displayThinkingLevel, modelSwitching,
    newSessionModelOverrideRef, thinkingLevelOverrideRef,
    setPendingModel, beginLiveStateRead, applyLiveState, applySessionRead, applyNewSessionStartState,
    loadModels, loadAllModels, handleModelChange, handleSetDefaultModel, handleThinkingLevelChange, handleSetDefaultThinkingLevel,
  };
}
