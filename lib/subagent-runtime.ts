import {
  createAgentSessionFromServices,
  getAgentDir,
  initTheme,
  SessionManager,
  SettingsManager,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "./pi-types";
import {
  subagentNotificationText,
  subagentToolDetails,
  type ResumeSubagentRequest,
  type StartSubagentRequest,
  type SubagentExecution,
  type SubagentExtensionRuntime,
} from "./subagent-extension";
import {
  readSubagentRun,
  readSubagentSessionResources,
  resolveSubagentProfile,
  SUBAGENT_META_TYPE,
  SUBAGENT_STATUS_TYPE,
  SUBAGENT_RESULT_TYPE,
  settleOrphanedSubagentStatus,
  type SubagentMetadata,
  type SubagentProfile,
  type SubagentResultMetadata,
  type SubagentRunInfo,
} from "./subagents";
import type { DebugParentNotification, DebugSubagentRun } from "./debug-types";
import { buildSubagentPromptPlan, serializeParentContext, subagentPromptLoaderOptions } from "./subagent-prompt";
import { createExactSystemPromptExtension } from "./exact-system-prompt";
import { prepareGitBranchSource } from "./extension-frame";
import { appendSubagentInputFiles, loadSubagentInputFiles, subagentInputLimits } from "./subagent-input";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { createSubagentSessionServices } from "./subagent-resources";
import { subagentToolExclusions, subagentToolPolicy } from "./subagent-tool-policy";
import { resolveShellTools } from "./powershell-settings";
import { isBuiltInSubagentsEnabled, readSubagentSettings } from "./subagent-settings";
import { SubagentQueue } from "./subagent-queue";
import { addWorktree, isWorktreeRoot, removeWorktree } from "./worktree";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeUnflushedSession } from "./session-file-write";
import { isThinkingLevel } from "./thinking-levels";
import { refusal } from "./errors";
import { isReadOnlySelection, isWriteCapableTool } from "./mcp-read-only-policy";
import { readSessionToolSelection } from "./session-tool-selection";

interface HostSession {
  readonly inner: AgentSessionLike;
  readonly sessionFile: string;
  readonly cwd: string;
  isAlive(): boolean;
  isRunning(): boolean;
  waitUntilReady(): Promise<void>;
  waitForCompactionContinuation?(): Promise<void> | undefined;
  promptDelegated?(message: string, signal?: AbortSignal): Promise<void>;
  abortDelegated?(): Promise<void>;
}

export interface SubagentRuntimeDependencies {
  getSession(sessionId: string): HostSession | undefined;
  registerSession(
    inner: AgentSessionLike,
    options?: { exactSystemPrompt?: string; chatOnly?: boolean; mcpHost?: import("./mcp-host").McpHost },
  ): void | Promise<void>;
  /** Use the parent's model runtime on a delegated cold reopen, as at spawn. */
  reopenSession(sessionId: string, sessionFile: string, options?: { parentModelRuntime?: ModelRuntime }): Promise<HostSession>;
  resolveSessionPath(sessionId: string): Promise<string | null>;
  invalidateSessionList(): void;
  isBuiltInSubagentsEnabled?(): boolean;
}

export interface SubagentController {
  readonly extensionRuntime: SubagentExtensionRuntime;
  get(sessionId: string): Promise<SubagentRunInfo | null>;
  steer(sessionId: string, message: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  /** A turn in a child's own chat ended: settles the run a restart cut off, if that is what the file holds. */
  settleDirectTurn(sessionId: string, aborted: boolean, fromIndex?: number): void;
}

type StoredSubagentExecution = {
  run: SubagentRunInfo;
  completion: Promise<SubagentRunInfo>;
  abortRequested: boolean;
  /** Execution ended; only result recording/cleanup remains. The chat may already be in use. */
  settling?: boolean;
  /** Set once the turn limit ends the run; later steering is refused instead of starting another turn. */
  turnLimitReached?: boolean;
  /**
   * Set once the run has used its turns (`turnCount >= max_turns`): a report steered in from here
   * would buy a turn past the limit, and the limiter could then fail a run that had finished.
   */
  turnsUsed?: boolean;
  cancelQueued?: () => boolean;
  promptController?: AbortController;
  /** Dispatch time of this run, including resumes. */
  dispatchedAt?: number;
  /** Legacy hot-reload diagnostic field. Preparation now belongs to the wrapper. */
  mcpWait?: AbortController;
};

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

/** Stop the waiter, not the shared one-time binding; a later run can reuse it. */
export async function waitForSubagentReadiness<T>(ready: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return ready;
  let cancel!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(new DOMException("Subagent cancelled before prompting", "AbortError"));
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([ready, cancelled]); }
  finally { signal.removeEventListener("abort", cancel); }
}

async function promptDelegated(wrapper: HostSession | undefined, inner: AgentSessionLike, message: string, stored: StoredSubagentExecution): Promise<void> {
  throwIfSubagentCancelled(stored);
  const resources = readSubagentSessionResources(inner.sessionManager.getEntries());
  if (resources?.version === 3 && (resources.codeMode || resources.loadMcp)
    && (typeof wrapper?.promptDelegated !== "function" || typeof wrapper.waitUntilReady !== "function")) {
    throw new Error("Subagent host capabilities require delegated wrapper preparation");
  }
  // Validate required host preparation before reporting a closed wrapper: a missing registration
  // is a capability boundary failure, not permission to prompt the SDK session directly.
  if (!wrapper?.isAlive()) throw new Error(SUBAGENT_CLOSED_BEFORE_RUN);
  if (wrapper.promptDelegated) return wrapper.promptDelegated(message, (stored.promptController ??= new AbortController()).signal);
  const signal = (stored.promptController ??= new AbortController()).signal;
  await waitForSubagentReadiness(wrapper.waitUntilReady(), signal);
  throwIfSubagentCancelled(stored);
  if (!wrapper.isAlive()) throw new Error(SUBAGENT_CLOSED_BEFORE_RUN);
  const cancel = () => void inner.abort().catch((error: unknown) => {
    console.error("[pi-web] could not abort the delegated run:", error);
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await inner.prompt(message, { source: "rpc" });
    const continuation = wrapper.waitForCompactionContinuation?.();
    if (continuation) await continuation;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function abortDelegated(wrapper: HostSession | undefined, inner: AgentSessionLike, stored?: StoredSubagentExecution): Promise<void> {
  stored?.promptController?.abort();
  return wrapper?.abortDelegated ? wrapper.abortDelegated() : inner.abort();
}

/** Check admission after every readiness await; aborting an idle SDK session alone cannot stop a later prompt. */
function throwIfSubagentCancelled(stored: StoredSubagentExecution, signal?: AbortSignal): void {
  if (signal?.aborted) stored.abortRequested = true;
  if (stored.abortRequested) throw new Error("Subagent cancelled before prompting");
}

/** A run's completion `notifyParent()` is delivering; `since` is absent on one added before a hot reload. */
type ParentNotification = Pick<SubagentRunInfo, "sessionId" | "parentSessionId" | "completedAt"> & { since?: number };

declare global {
  var __piSubagentRuns: Map<string, StoredSubagentExecution> | undefined;
  var __piSubagentQueue: SubagentQueue<SubagentRunInfo> | undefined;
  var __piSubagentConsumedResults: Map<string, string> | undefined;
  var __piSubagentParentNotifications: Set<ParentNotification> | undefined;
}
const SUBAGENT_CONTEXT_LIMIT = 50_000;
const PARENT_IDLE_POLL_MS = 200;

/**
 * A run prompts the SDK session its wrapper held at dispatch. The wrapper is idle while the run
 * waits in the queue, and one closed meanwhile (a project trust rebuild; the idle timer spares a
 * session with a run in the map) has disposed it: pi then persists none of the run's messages and
 * the run records no error, so a failed request read as completed with no output (#1590).
 */
export const SUBAGENT_CLOSED_BEFORE_RUN = "Subagent session was closed before its run started. Start a new subagent instead.";

const TURN_LIMIT_INSTRUCTION = "You have reached your turn limit. Wrap up immediately and provide your final answer now.";

function entryCount(sessionManager: { getEntries?: () => unknown }): number {
  const entries = sessionManager.getEntries?.();
  return Array.isArray(entries) ? entries.length : 0;
}

/**
 * The outcome of the last assistant message appended *since `fromIndex`*, so one run never reads
 * an earlier aborted/failed turn. pi resolves `prompt()` normally for provider failures and
 * child-chat stops, recording the reason and any partial text on the assistant message.
 */
function lastAssistantOutcome(
  sessionManager: { getEntries?: () => unknown },
  fromIndex: number,
): { text?: string; aborted?: true; error?: string } | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  for (let i = entries.length - 1; i >= fromIndex; i -= 1) {
    const entry = entries[i] as { type?: unknown; message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown; content?: unknown } };
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const message = entry.message;
    const content = Array.isArray(message.content) ? message.content : [];
    let text = "";
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
        text += (part as { text: string }).text;
      }
    }
    const trimmed = text.trim();
    if (message.stopReason === "aborted") return { aborted: true, ...(trimmed ? { text: trimmed } : {}) };
    if (message.stopReason === "error") {
      const error = typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "Provider returned an error";
      return { error, ...(trimmed ? { text: trimmed } : {}) };
    }
    return trimmed ? { text: trimmed } : {};
  }
  return undefined;
}

type RunMessage = { role?: unknown; stopReason?: unknown; content?: unknown };

function messageText(message: RunMessage): string {
  if (!Array.isArray(message.content)) return typeof message.content === "string" ? message.content.trim() : "";
  return message.content
    .map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("").trim();
}

type RunEntry = { type?: unknown; id?: unknown; targetId?: unknown; replacement?: { content?: unknown } | null; message?: RunMessage };

/**
 * A run's report: the text of every assistant message the run appended (entries from `from` on)
 * that ended its turn without tool calls, in order. A steer that reaches the child while it writes
 * its answer starts another turn after it, and that turn's reply (often a short acknowledgement)
 * alone would replace the report (#1726). Messages are read as pi projects them for the model: a
 * `context_edit` with no replacement drops one (pi's own recovery omits a provider error before
 * its retry and a `length`-truncated draft before its compaction retry), and one with a
 * replacement rewrites its content, the latest edit winning. The run's last message counts
 * however it ended, as `getLastAssistantText()` reads it, so a stopped or limited run keeps its
 * partial output. The session's entries are append-only, so compaction during the run keeps
 * earlier answers, and a resumed run never reports an earlier run's text.
 */
function runResultText(sessionManager: { getEntries?: () => unknown }, from: number): string | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  const runEntries = (entries as RunEntry[]).slice(from);
  // An edit always follows its target, so the run's own range holds every edit of its messages.
  const edits = new Map<unknown, RunEntry["replacement"]>();
  for (const entry of runEntries) if (entry?.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  const messages = runEntries.flatMap((entry): RunMessage[] => {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return [];
    if (!edits.has(entry.id)) return [entry.message];
    const replacement = edits.get(entry.id);
    if (!replacement) return [];
    const content = typeof replacement.content === "string" ? [{ type: "text", text: replacement.content }] : replacement.content;
    return [{ ...entry.message, content }];
  });
  let last = messages.length - 1;
  // `getLastAssistantText()` passes over a request stopped before any output.
  while (last >= 0 && messages[last].stopReason === "aborted" && Array.isArray(messages[last].content) &&
    (messages[last].content as unknown[]).length === 0) last -= 1;
  const texts = messages.flatMap((message, index) => {
    const answer = index === last || (message.stopReason !== "error" && message.stopReason !== "aborted" &&
      !(Array.isArray(message.content) && message.content.some((block: { type?: unknown }) => block?.type === "toolCall")));
    const text = answer ? messageText(message) : "";
    return text ? [text] : [];
  });
  return texts.length ? texts.join("\n\n") : undefined;
}

function turnLimitError(turnLimit: number, undelivered: readonly string[]): string {
  const error = `Subagent reached its turn limit (${turnLimit}) without completing the task.`;
  if (undelivered.length === 0) return error;
  return `${error} These queued messages were not delivered:\n${undelivered.map((text) => `- ${text}`).join("\n")}`;
}

type TurnLimitedSession = Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"];

/**
 * Holds a run to the profile's `max_turns` through the SDK's awaited `finishTurn` hook: one
 * wrap-up turn when the SDK would otherwise continue, then `end`. Every run, a `resume`
 * included, counts from zero. Returns undefined with no limit; `restore()` undoes the hooks.
 */
function installTurnLimiter(
  inner: TurnLimitedSession,
  stored: StoredSubagentExecution,
  turnLimit: number | undefined,
): { error(): string | undefined; restore(): void } | undefined {
  if (!turnLimit) return undefined;
  let turnCount = 0;
  let maxTurnsReached = false;
  let undelivered: string[] = [];
  const previousFinishTurn = inner.agent.finishTurn;
  const previousSteeringMode = inner.agent.steeringMode;
  // Finalized events retain the SDK's terminate hint; tool-result messages do not.
  const terminatingTools = new Set<string>();
  const unsubscribeTools = inner.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.result?.terminate === true) {
      terminatingTools.add(event.toolCallId);
    }
  });
  inner.agent.finishTurn = async (turn, signal) => {
    const decision = (await previousFinishTurn?.(turn, signal)) ?? undefined;
    const toolsContinue = turn.toolResults.some((message) => !terminatingTools.has(message.toolCallId));
    terminatingTools.clear();
    turnCount += 1;
    const atOrPastLimit = turnCount >= turnLimit;
    if (atOrPastLimit) stored.turnsUsed = true;
    if (signal?.aborted || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return decision;
    const queued = inner.agent.hasQueuedMessages();
    const needsAnotherTurn = toolsContinue || decision?.action === "continue" || queued;
    if (!atOrPastLimit) return decision;
    // An SDK `end` alone can still start a new run from queued input. Drain it at the
    // boundary (including an explicit `end` on the last ordinary turn), preserving the texts.
    if (decision?.action === "end" ? queued : turnCount > turnLimit && needsAnotherTurn) {
      maxTurnsReached = true;
      stored.turnLimitReached = true;
      const { steering, followUp } = inner.clearQueue();
      undelivered = [...undelivered, ...steering, ...followUp];
      return { action: "end" };
    }
    if (decision?.action === "end" || !needsAnotherTurn) return decision;
    // The awaited SDK boundary delivers the instruction before the wrap-up request.
    // In one-at-a-time mode a steer queued earlier would take the wrap-up turn and
    // leave the instruction for later, so that turn takes everything queued.
    inner.agent.steeringMode = "all";
    await inner.steer(TURN_LIMIT_INSTRUCTION);
    return decision;
  };
  return {
    error: () => (maxTurnsReached ? turnLimitError(turnLimit, undelivered) : undefined),
    restore: () => {
      inner.agent.finishTurn = previousFinishTurn;
      inner.agent.steeringMode = previousSteeringMode;
      unsubscribeTools();
    },
  };
}

function getSubagentRuns(): Map<string, StoredSubagentExecution> {
  if (!globalThis.__piSubagentRuns) globalThis.__piSubagentRuns = new Map();
  return globalThis.__piSubagentRuns;
}

/**
 * Cancel the current stored run of a session, as the wrapper's Stop does: mark only a queued or
 * running run aborted, end a queued one, and abort its per-run controller so a run still waiting
 * on the wrapper (readiness or MCP preparation) never sends its prompt. An idle or finished
 * session is untouched, so a Stop cannot poison a later run on the same wrapper.
 */
export function requestSubagentRunAbort(sessionId: string): boolean {
  const stored = getSubagentRuns().get(sessionId);
  if (!stored || (stored.run.status !== "running" && stored.run.status !== "queued")) return false;
  stored.abortRequested = true;
  if (stored.run.status === "queued") {
    stored.cancelQueued?.();
    return true;
  }
  stored.promptController?.abort();
  return true;
}

/**
 * Take a run out of the run map unless a newer run of that session took its place; true when it
 * was still there. Runs call it from `finally` too: a throw before the result entry is written (a
 * session file append failing) must not leave it there, where it would read as running and keep
 * `hasUnsettledSubagentRun()` true for its parent until the server restarts.
 */
function dropSubagentRun(sessionId: string, stored: StoredSubagentExecution): boolean {
  const runs = getSubagentRuns();
  if (runs.get(sessionId) !== stored) return false;
  runs.delete(sessionId);
  return true;
}

/**
 * Runs whose completion `notifyParent()` is still delivering: the run has left the
 * run map, but the report reaches the parent only at its next turn boundary, or once it is ready
 * and idle. An entry leaves as soon as a parent run has taken the report (steered in) or the turn
 * it starts is under way, since that run then stands for it.
 */
function getParentNotifications(): Set<ParentNotification> {
  globalThis.__piSubagentParentNotifications ??= new Set();
  return globalThis.__piSubagentParentNotifications;
}

/**
 * Runs that can still start a turn in their parent: those in the run map, and notifications
 * not yet delivered whose result the parent has not collected with `get_subagent_result`
 * (`deliverParentNotification()` drops a collected one without a turn).
 */
function unsettledSubagentRuns(): ParentNotification[] {
  const consumed = getConsumedSubagentResults();
  return [
    ...[...getSubagentRuns().values()].map((stored) => stored.run),
    ...[...getParentNotifications()].filter((run) => !run.completedAt || consumed.get(run.sessionId) !== run.completedAt),
  ];
}

/**
 * Whether a subagent run under this session, at any depth, is still unsettled: its end can
 * start a turn there (`notifyParent()`, `triggerTurn`). A run counts from dispatch until its
 * result is written (the run map), then until its parent notification is steered into a running
 * parent or starts a turn there, or the delivery is dropped or fails. A hidden page keeps the session's event stream while this
 * holds (#1283), and a main session's run that ends meanwhile announces no completion: the
 * turn a report starts decides that (#1434).
 */
export function hasUnsettledSubagentRun(sessionId: string): boolean {
  return subagentFamily(sessionId, unsettledSubagentRuns()).size > 1;
}

/** `sessionId` and every session under it, at any depth, by the rows' direct parents. */
function subagentFamily(sessionId: string, runs: readonly Pick<SubagentRunInfo, "sessionId" | "parentSessionId">[]): Set<string> {
  const family = new Set([sessionId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const run of runs) {
      if (!family.has(run.parentSessionId) || family.has(run.sessionId)) continue;
      family.add(run.sessionId);
      grew = true;
    }
  }
  return family;
}

/**
 * The run map and the parent notifications for the debug panel: every row, or with a session id
 * the rows under it at any depth (the family `hasUnsettledSubagentRun()` walks). States, flags and
 * times only, never a task, a result, an error or a path. It reads the tables as they are: nothing
 * is created, cancelled or aborted.
 */
export function subagentDebugSnapshot(sessionId?: string): { runs: DebugSubagentRun[]; notifications: DebugParentNotification[] } {
  const stored = [...(globalThis.__piSubagentRuns?.values() ?? [])];
  const pending = [...(globalThis.__piSubagentParentNotifications ?? [])];
  const family = sessionId === undefined
    ? undefined
    : subagentFamily(sessionId, [...stored.map((entry) => entry.run), ...pending]);
  const under = (row: Pick<SubagentRunInfo, "parentSessionId">) => !family || family.has(row.parentSessionId);
  return {
    runs: stored.filter((entry) => under(entry.run)).map((entry) => ({
      sessionId: entry.run.sessionId,
      parentSessionId: entry.run.parentSessionId,
      status: typeof entry.run.status === "string" ? entry.run.status : "unknown",
      profile: typeof entry.run.profile === "string" && entry.run.profile ? entry.run.profile : null,
      background: entry.run.runInBackground === true,
      resumed: entry.run.resumed === true,
      dispatchedAt: typeof entry.dispatchedAt === "number" ? entry.dispatchedAt : null,
      abortRequested: entry.abortRequested === true,
      mcpWaiting: globalThis.__piSessions?.get(entry.run.sessionId)?.getDebugSnapshot?.().run.waitingForMcp ?? Boolean(entry.mcpWait),
    })),
    notifications: pending.filter(under).map((row) => ({
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      since: typeof row.since === "number" ? row.since : null,
    })),
  };
}

/** Every session `hasUnsettledSubagentRun()` holds for: the parents of the unsettled runs. */
export function getSessionIdsWithUnsettledSubagentRuns(): string[] {
  return [...new Set(unsettledSubagentRuns().map((run) => run.parentSessionId))];
}

function getSubagentQueue(): SubagentQueue<SubagentRunInfo> {
  if (!globalThis.__piSubagentQueue) globalThis.__piSubagentQueue = new SubagentQueue();
  return globalThis.__piSubagentQueue;
}

type SubagentRunIdentity = Pick<SubagentRunInfo, "sessionId" | "completedAt">;

/**
 * Runs whose terminal result the parent already collected with `get_subagent_result`,
 * keyed by subagent session ID and holding the collected run's `completedAt`. `resume` reruns
 * the same session ID, so the mark must name the run: a parent that polls *after* a run's
 * notification was delivered leaves a mark nothing consumes, and a bare session ID would let it
 * swallow the next run's notification (#987). `resume` deliberately does not clear the entry:
 * the parent can collect a run and resume it in the same turn while that run's notification is
 * still held, and the mark must keep suppressing it. A foreground run whose Agent wait expired
 * also notifies; collecting any terminal run can suppress its report. Each session holds at most
 * one entry.
 */
function getConsumedSubagentResults(): Map<string, string> {
  // A hot reload can leave the pre-#987 Set on globalThis; replace it rather than call Map methods on it.
  if (!(globalThis.__piSubagentConsumedResults instanceof Map)) globalThis.__piSubagentConsumedResults = new Map();
  return globalThis.__piSubagentConsumedResults;
}

function markResultConsumed(run: SubagentRunIdentity): void {
  // A terminal run without `completedAt` (interrupted) never notifies, so there is nothing to drop.
  if (!run.completedAt) return;
  getConsumedSubagentResults().set(run.sessionId, run.completedAt);
}

/** Take the mark only when it names this very run; a mark left by an earlier run is ignored. */
function takeResultConsumed(run: SubagentRunIdentity): boolean {
  const consumed = getConsumedSubagentResults();
  if (!run.completedAt || consumed.get(run.sessionId) !== run.completedAt) return false;
  consumed.delete(run.sessionId);
  return true;
}

const PARENT_NOTIFICATION_TYPE = "pi-web:subagent-notification";

function parentNotificationMessage(run: SubagentRunInfo) {
  return {
    customType: PARENT_NOTIFICATION_TYPE,
    content: subagentNotificationText(run),
    display: true,
    details: subagentToolDetails(run),
  };
}

/** The parent's copy of this run's notification: the details name the run, as the consumed mark does. */
function isParentNotificationFor(message: unknown, run: SubagentRunIdentity): boolean {
  const candidate = message as { role?: unknown; customType?: unknown; details?: { sessionId?: unknown; completedAt?: unknown } } | undefined;
  return candidate?.role === "custom" && candidate.customType === PARENT_NOTIFICATION_TYPE
    && candidate.details?.sessionId === run.sessionId && candidate.details.completedAt === run.completedAt;
}

function peekAllSteersOrFollowUps(agent: TurnLimitedSession["agent"]) {
  const mode = agent.steeringMode;
  try {
    // peekQueuedMessages prefers steering, and otherwise returns follow-ups. An outstanding
    // report offer can only match a steer. In "all" mode the entire steering queue is visible.
    agent.steeringMode = "all";
    return agent.peekQueuedMessages();
  } finally {
    agent.steeringMode = mode;
  }
}

/** A bare SDK abort can leave a steer unpolled. Move only this report out of the queue before
 *  waking the idle parent, leaving later steers and every follow-up untouched. */
function removeUnpolledReport(parent: HostSession, run: SubagentRunIdentity): void {
  const agent = parent.inner.agent as TurnLimitedSession["agent"];
  if (!agent.hasQueuedMessages()) return;
  const queued = peekAllSteersOrFollowUps(agent);
  if (!queued.some((message) => isParentNotificationFor(message, run))) return;
  agent.clearSteeringQueue();
  for (const message of queued) if (!isParentNotificationFor(message, run)) agent.steer(message);
}

type SteerOffer = { run: SubagentRunIdentity; recalled?: boolean };
const parentSteerOffers = new WeakMap<AgentSessionLike, Set<SteerOffer>>();

/** Recall rearms only reports cleared by this operation, not ones already polled and awaiting
 *  message_end. Snapshot and clear synchronously so the SDK cannot poll between them. */
export function clearQueueForRecall(inner: AgentSessionLike): ReturnType<AgentSessionLike["clearQueue"]> {
  const offers = parentSteerOffers.get(inner);
  if (!offers?.size || !inner.agent.hasQueuedMessages()) return inner.clearQueue();
  const queued = peekAllSteersOrFollowUps(inner.agent as TurnLimitedSession["agent"]);
  const removed = [...offers].filter(({ run }) => queued.some((message) => isParentNotificationFor(message, run)));
  const cleared = inner.clearQueue();
  for (const offer of removed) {
    offer.recalled = true;
    offers.delete(offer);
  }
  return cleared;
}

/**
 * Whether pi takes a steer queued at this `turn_end` before the parent's next model call. It
 * does not after an error or aborted response, which end the run, or once Stop aborted it; nor
 * into a parent that is itself a subagent and has used its turns (`max_turns`): a steer there
 * would start a turn past the limit, or make AgentSession run again after the limiter's `end`,
 * and a run that answered could end as failed. An earlier queued message goes first in
 * the `one-at-a-time` steering mode, so the report waits for a turn whose queue is empty.
 */
function canSteerAfterTurn(parent: HostSession, parentSessionId: string, message: unknown): boolean {
  const stopReason = (message as { stopReason?: unknown } | undefined)?.stopReason;
  if (stopReason === "error" || stopReason === "aborted") return false;
  if (parent.inner.agent.signal?.aborted) return false;
  if (parent.inner.agent.hasQueuedMessages()) return false;
  const stored = getSubagentRuns().get(parentSessionId);
  return stored?.turnLimitReached !== true && stored?.turnsUsed !== true;
}

/**
 * A run lives in `getSubagentRuns()` from dispatch until its result entry is written, so a
 * persisted `running` / `queued` status reaching `get()` without that entry (and without a running
 * wrapper) was left by a process that stopped mid-run and will never be finished. Report it as
 * `interrupted` so `get_subagent_result({ wait: true })` returns instead of polling forever, and
 * `resume` can pick the session up again.
 */
function settleOrphanedRun(run: SubagentRunInfo): SubagentRunInfo {
  return { ...run, status: settleOrphanedSubagentStatus(run.status) };
}

/** The status of a run this process still holds, so a listing does not have to guess from its file. */
export function getLiveSubagentStatus(sessionId: string): SubagentRunInfo["status"] | undefined {
  return getSubagentRuns().get(sessionId)?.run.status;
}

function findSubagentModel(runtime: ModelRuntime, reference: string) {
  const slash = reference.indexOf("/");
  // `provider/modelId` is a hint, as in pi's `--model`: the whole text may also be one provider's
  // own id that contains a slash (`zai/glm-5` on a gateway, OpenRouter's `anthropic/...` ids).
  const named = slash > 0 ? runtime.getModel(reference.slice(0, slash), reference.slice(slash + 1)) : undefined;
  if (named) return named;
  const matches = runtime.getModels().filter((model) => model.id === reference);
  if (matches.length > 1) throw new Error(`Subagent model is ambiguous; use provider/modelId: ${reference}`);
  return matches[0];
}

/**
 * Reads a model reference as pi's `--model` does: `provider/modelId` or a bare id, optionally
 * followed by `:<thinking level>`. The whole reference is tried first, so an id that itself
 * contains a colon (`qwen3:8b`) still matches; a suffix that is no thinking level never matches.
 */
export function parseSubagentModel(runtime: ModelRuntime, value: string | undefined) {
  if (!value?.trim()) return undefined;
  const requested = value.trim();
  const exact = findSubagentModel(runtime, requested);
  if (exact) return { model: exact };
  const colon = requested.lastIndexOf(":");
  const level = requested.slice(colon + 1);
  if (colon > 0 && isThinkingLevel(level)) {
    const model = findSubagentModel(runtime, requested.slice(0, colon));
    if (model) return { model, thinkingLevel: level };
  }
  throw new Error(`Subagent model not found: ${requested}`);
}

/** A protected role ignores the parent's model parameter, even if that parameter is invalid. */
function resolveSubagentModel(
  runtime: ModelRuntime,
  profile: Pick<SubagentProfile, "model" | "allowParentModelOverride">,
  requestModel: string | undefined,
): ReturnType<typeof parseSubagentModel> {
  if (profile.model?.trim() && profile.allowParentModelOverride !== true) {
    return parseSubagentModel(runtime, profile.model);
  }
  return parseSubagentModel(runtime, requestModel) ?? parseSubagentModel(runtime, profile.model);
}

/**
 * The model the child is expected to run (the call's, else the profile's, else the parent's),
 * looked up early to size `input_files` before a worktree or child session exists (#1199). It
 * never throws: the child's model is resolved for real, and a bad reference refused, only after
 * the child's services have refreshed the shared runtime from models.json and registered its
 * extensions' providers. A reference this lookup misses leaves the files the flat limit.
 */
function expectedSubagentModel(
  runtime: ModelRuntime,
  profile: Pick<SubagentProfile, "model" | "allowParentModelOverride">,
  callModel: string | undefined,
  parentModel: AgentSessionLike["model"],
) {
  try {
    return resolveSubagentModel(runtime, profile, callModel)?.model ?? parentModel;
  } catch {
    return undefined;
  }
}

/**
 * A session pinned to a read-only tool selection (the Read-only preset) keeps `Agent`, so it
 * refuses a child whose tools can write files or run commands: the child would do what the
 * pin keeps the parent from doing. Read-only profiles (explore, plan) and chat-only ones run.
 */
function refuseWriteCapableChild(parentContext: StartSubagentRequest["parentContext"], name: string, tools: () => readonly string[], createsWorktree = false): void {
  const selection = readSessionToolSelection(parentContext.sessionManager.getEntries());
  if (!isReadOnlySelection(selection)) return;
  // A new branch and checkout mutate the repository even for a read-only child.
  if (createsWorktree) throw new Error("This session uses a read-only tool selection, so it cannot create a git worktree for an isolated subagent. Omit isolation: \"worktree\", or switch the session to a preset that allows changes.");
  // Looked up only under a read-only pin, so other parents never ask a reopened child for its tools.
  const writing = tools().filter(isWriteCapableTool);
  if (writing.length === 0) return;
  throw new Error(`This session uses a read-only tool selection, so it cannot run the "${name}" subagent, whose tools can change files or run commands (${writing.join(", ")}). Use a read-only profile such as "explore" or "plan", or switch the session to a preset that allows changes.`);
}

function parentContextText(parent: HostSession): string {
  return serializeParentContext(parent.inner.sessionManager.buildSessionContext().messages, SUBAGENT_CONTEXT_LIMIT);
}

/**
 * pi creates a session file only once the session holds a user or assistant message, so a run
 * that ended before its prompt reached the model (stopped while queued or connecting MCP servers,
 * a provider without credentials) kept its metadata and result in memory only. Once the idle
 * child's wrapper was released, `get_subagent_result` and `resume` answered `Subagent not found`
 * for an id the parent had been given, and the session left the sidebar. Write the file when the
 * child is dispatched; `setSessionFile()` reloads it, so pi appends every later entry to it.
 */
function persistChildSession(sessionManager: SessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || existsSync(sessionFile)) return;
  if (!writeUnflushedSession(sessionManager, sessionFile)) return;
  sessionManager.setSessionFile(sessionFile);
}

async function cleanupWorktree(
  parentCwd: string,
  worktree: { path: string; branch: string } | undefined,
): Promise<string | undefined> {
  if (!worktree) return undefined;
  try {
    await removeWorktree(parentCwd, worktree.path);
    return undefined;
  } catch (error) {
    return `Worktree retained at ${worktree.path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Writes a settled run's result entry, which `readSubagentRun()` reads back, and returns the run as
 * recorded. An isolated run's entry keeps whether its worktree path still exists now, which decides
 * what the parent is told about it, live and read back alike (#1202): a checkout removed during
 * the run is gone though git's removal then failed, and a resumed run removes nothing.
 */
function recordResult(sessionManager: SessionManager, run: SubagentRunInfo): SubagentRunInfo {
  const recorded = run.worktreePath ? { ...run, worktreeExists: existsSync(run.worktreePath) } : run;
  const entry: SubagentResultMetadata = {
    version: 1,
    status: recorded.status as SubagentResultMetadata["status"],
    completedAt: recorded.completedAt!,
    ...(recorded.result ? { result: recorded.result } : {}),
    ...(recorded.error ? { error: recorded.error } : {}),
    ...(recorded.worktreeCleanupError ? { worktreeCleanupError: recorded.worktreeCleanupError } : {}),
    ...(recorded.worktreeExists !== undefined ? { worktreeExists: recorded.worktreeExists } : {}),
  };
  sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, entry);
  return recorded;
}

/**
 * The model runtime a child of `parent` runs on: its parent's, so the parent's model is there
 * even when a provider only the parent's extensions registered serves it, which a child that
 * loads no extensions could not register itself. Spawn uses it, and a resume that reopens the
 * child passes it on (startRpcSession() takes it from an open parent otherwise).
 */
function childModelRuntime(parent: HostSession): ModelRuntime {
  return parent.inner.modelRuntime as ModelRuntime;
}

export function createSubagentController(
  dependencies: SubagentRuntimeDependencies,
): SubagentController {
  /**
   * Queue a child's run and settle it: shared by `start` and `resume`, which differ only in how
   * they set the child up. Records the run (`getSubagentRuns()`) at once, ties a foreground run
   * to the parent's abort signal, and, when the queue starts it, prompts the child, waits out a
   * compaction's continuation and classifies how it ended. `cleanup` runs once the run is over,
   * started or not (an isolated child's worktree), and its error goes into the result.
   */
  function dispatchRun(params: {
    initialRun: SubagentRunInfo;
    parentSessionId: string;
    manager: SessionManager;
    inner: TurnLimitedSession;
    session?: HostSession;
    ready?: Promise<{ ok: true } | { ok: false; error: unknown }>;
    task: string;
    turnLimit: number | undefined;
    runInBackground: boolean;
    signal?: AbortSignal;
    onUpdate?: (run: SubagentRunInfo) => void;
    cleanup?: () => Promise<string | undefined>;
  }): SubagentExecution {
    const { initialRun, parentSessionId, manager, inner, session, ready, task, turnLimit, runInBackground, onUpdate, cleanup } = params;
    const signal = runInBackground ? undefined : params.signal;
    const sessionId = initialRun.sessionId;
    let resolveCompletion!: (run: SubagentRunInfo) => void;
    const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
    const stored: StoredSubagentExecution = { run: initialRun, completion, abortRequested: false, dispatchedAt: Date.now() };
    getSubagentRuns().set(sessionId, stored);
    onUpdate?.(initialRun);
    dependencies.invalidateSessionList();

    const getChild = () => {
      const candidate = session ?? dependencies.getSession(sessionId);
      return candidate?.inner === inner ? candidate : undefined;
    };
    const handleParentAbort = () => {
      stored.abortRequested = true;
      if (stored.run.status === "queued") stored.cancelQueued?.();
      else void abortDelegated(getChild(), inner, stored).catch((error: unknown) => {
        console.error("[pi-web] could not abort the delegated run:", error);
      });
    };
    if (signal?.aborted) handleParentAbort();
    else signal?.addEventListener("abort", handleParentAbort, { once: true });

    /** Record how the run ended (after `cleanup`) and let it go. */
    const settle = async (ended: SubagentRunInfo): Promise<SubagentRunInfo> => {
      stored.settling = true;
      const cleanupError = await cleanup?.();
      const result = recordResult(manager, cleanupError ? { ...ended, worktreeCleanupError: cleanupError } : ended);
      stored.run = result;
      onUpdate?.(result);
      if (dropSubagentRun(sessionId, stored)) dependencies.invalidateSessionList();
      return result;
    };

    const runToResult = async (): Promise<SubagentRunInfo> => {
      // Reached only when the abort fires while the run is being queued, before `cancelQueued`
      // is set; a run aborted later in the queue ends in `finishQueuedAbort`.
      if (stored.abortRequested) {
        return settle({ ...initialRun, status: "aborted", completedAt: new Date().toISOString() });
      }
      stored.run = { ...stored.run, status: "running" };
      manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
      onUpdate?.(stored.run);
      dependencies.invalidateSessionList();
      let limiter: ReturnType<typeof installTurnLimiter>;
      let result: SubagentRunInfo;
      // Only messages appended during this run contribute its answer or failure.
      const runStart = entryCount(manager);
      try {
        throwIfSubagentCancelled(stored, signal);
        if (ready) {
          const registration = await waitForSubagentReadiness(ready, (stored.promptController ??= new AbortController()).signal);
          throwIfSubagentCancelled(stored, signal);
          if (!registration.ok) throw registration.error;
        }
        limiter = installTurnLimiter(inner, stored, turnLimit);
        await promptDelegated(getChild(), inner, task, stored);
        const text = runResultText(manager, runStart);
        const stop = lastAssistantOutcome(manager, runStart);
        const aborted = stored.abortRequested || stop?.aborted === true;
        const errorMessage = aborted ? undefined : stop?.error ?? limiter?.error();
        result = {
          ...initialRun,
          status: aborted ? "aborted" : errorMessage ? "failed" : "completed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        };
      } catch (error) {
        const text = runResultText(manager, runStart);
        const aborted = stored.abortRequested || signal?.aborted || isAbortError(error);
        result = {
          ...initialRun,
          status: aborted ? "aborted" : "failed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(!aborted ? { error: error instanceof Error ? error.message : String(error) } : {}),
        };
      } finally {
        limiter?.restore();
        signal?.removeEventListener("abort", handleParentAbort);
      }
      return settle(result);
    };
    const execute = async (): Promise<SubagentRunInfo> => {
      try {
        return await runToResult();
      } finally {
        signal?.removeEventListener("abort", handleParentAbort);
        if (dropSubagentRun(sessionId, stored)) dependencies.invalidateSessionList();
      }
    };
    const finishQueuedAbort = async () => {
      if (stored.run.status !== "queued") return;
      signal?.removeEventListener("abort", handleParentAbort);
      try {
        resolveCompletion(await settle({ ...initialRun, status: "aborted", completedAt: new Date().toISOString() }));
      } finally {
        if (dropSubagentRun(sessionId, stored)) dependencies.invalidateSessionList();
      }
    };

    let queued: ReturnType<SubagentQueue<SubagentRunInfo>["enqueue"]>;
    try {
      queued = getSubagentQueue().enqueue(parentSessionId, readSubagentSettings().maxConcurrent, execute, (state) => {
        if (state === "queued") manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
        stored.run = { ...stored.run, status: state };
        onUpdate?.(stored.run);
        dependencies.invalidateSessionList();
      }, finishQueuedAbort);
    } catch (error) {
      signal?.removeEventListener("abort", handleParentAbort);
      if (dropSubagentRun(sessionId, stored)) dependencies.invalidateSessionList();
      throw error;
    }
    stored.cancelQueued = queued.cancel;
    if (signal?.aborted) stored.abortRequested = true;
    if (stored.abortRequested) queued.cancel();
    void queued.promise.then(resolveCompletion, (error) => {
      if (dropSubagentRun(sessionId, stored)) dependencies.invalidateSessionList();
      resolveCompletion({ ...initialRun, status: "failed", completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    });
    return { run: stored.run, completion };
  }

  async function start(request: StartSubagentRequest): Promise<SubagentExecution> {
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? isBuiltInSubagentsEnabled;
    if (!enabled()) throw new Error("Pi Web built-in sub-agents are disabled");
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    if (!parent.sessionFile) throw new Error("Parent session must be persisted before starting a subagent");

    let isolatedWorktree: { path: string; branch: string } | undefined;
    try {
      const profile = resolveSubagentProfile(parent.cwd, request.profile);
      if (!profile) throw new Error(`Unknown or disabled subagent profile: ${request.profile}`);
      const runInBackground = request.runInBackground ?? profile.runInBackground;
      const isolation = profile.isolation === "off" ? undefined : request.isolation ?? profile.isolation;
      refuseWriteCapableChild(request.parentContext, profile.name, () => profile.tools, isolation === "worktree");

      const parentModelRuntime = childModelRuntime(parent);
      // Sized by the window of the model expected to read the copy, and refused before a worktree
      // or child session exists.
      const inputFiles = loadSubagentInputFiles(parent.cwd, request.inputFiles ?? [], subagentInputLimits(
        expectedSubagentModel(parentModelRuntime, profile, request.model, parent.inner.model),
      ));
      if (isolation === "worktree") {
        // Match /api/worktrees: verify the root before checking out an enclosing repository.
        if (await isWorktreeRoot(parent.cwd) !== true) {
          throw new Error("Worktree isolation can only be used from a repository or worktree root");
        }
        isolatedWorktree = await addWorktree(parent.cwd, `pi-web-agent-${randomUUID()}`);
      }
      const childCwd = isolatedWorktree?.path ?? parent.cwd;
      const inheritContext = request.inheritContext ?? profile.inheritContext;
      const maxTurns = request.maxTurns ?? profile.maxTurns;
      if (maxTurns !== undefined && (!Number.isFinite(maxTurns) || maxTurns < 0)) {
        throw new Error("max_turns must be a non-negative number");
      }
      const turnLimit = maxTurns && maxTurns > 0 ? Math.floor(maxTurns) : undefined;
      const agentDir = getAgentDir();
      // The child's own folder decides, as it does for every session: created trusted by default,
      // a child that resolves no trust on load (one that loads no resources) read the project
      // settings of a folder never trusted. An isolated worktree needs its own actual decision.
      const settingsManager = SettingsManager.create(childCwd, agentDir, { projectTrusted: getProjectTrustStatus(childCwd, agentDir).trusted });
      const inheritedParentContext = inheritContext
        ? `The following is the active conversation context from the parent session. Use it only as background for the delegated task:\n${parentContextText(parent)}`
        : undefined;
      const promptPlan = buildSubagentPromptPlan({
        profileSystemPrompt: profile.systemPrompt,
        tools: profile.tools,
        loadSkills: profile.loadSkills,
        loadExtensions: profile.loadExtensions,
        codeMode: profile.codeMode,
        loadMcp: profile.loadMcp,
        promptMode: profile.promptMode,
        task: appendSubagentInputFiles(request.task, inputFiles),
        inheritedParentContext,
      });
      const { chatOnly, appendSystemPrompt, delegatedTask } = promptPlan;
      if (!chatOnly) initTheme();
      // Only the frozen builtin selection can grant a platform shell. Approved
      // extension tools must not be remapped into new builtin permissions.
      const builtinTools = resolveShellTools(profile.tools, settingsManager.getDefaultTools());
      const toolPolicy = subagentToolPolicy(profile);
      // Delegated creation bypasses startRpcSession; prepare before the wrapper's first bind.
      if (!chatOnly) await prepareGitBranchSource();
      const services = await createSubagentSessionServices({
        cwd: childCwd,
        agentDir,
        modelRuntime: parentModelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          noExtensions: !profile.loadExtensions,
          noSkills: !profile.loadSkills,
          ...subagentPromptLoaderOptions(promptPlan),
          // The exact prompt is sent through before_agent_start; see lib/exact-system-prompt.ts.
          ...(promptPlan.exactSystemPrompt !== undefined
            ? { extensionFactories: [createExactSystemPromptExtension(() => promptPlan.exactSystemPrompt)] }
            : {}),
        },
        ...((profile.loadExtensions || profile.loadSkills)
          ? { resourceLoaderReloadOptions: projectTrustReloadOptions(childCwd, agentDir) }
          : {}),
      }, { ...profile, version: 3, builtinTools, toolPolicy });

      // Approved services may refresh models.json or register a child-only provider. Resolve
      // against that runtime, retaining role protection, before a child SessionManager can write.
      const requestedModel = resolveSubagentModel(services.modelRuntime, profile, request.model);
      const thinking = (request.thinking ?? profile.thinking ?? requestedModel?.thinkingLevel ?? parent.inner.agent.state?.thinkingLevel) || undefined;
      if (thinking !== undefined && !isThinkingLevel(thinking)) {
        throw new Error(`Invalid subagent thinking level: ${thinking}`);
      }
      const sessionManager = isolatedWorktree
        ? SessionManager.create(childCwd, undefined, { parentSession: parent.sessionFile })
        : SessionManager.create(parent.cwd, undefined, { parentSession: parent.sessionFile });
      const createdAt = new Date().toISOString();
      const metadata: SubagentMetadata = {
        version: 1,
        parentSessionId,
        parentSessionPath: parent.sessionFile,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: request.description.trim() || profile.displayName,
        task: request.task,
        runInBackground,
        createdAt,
        resourceSnapshot: {
          version: 3,
          codeMode: profile.codeMode === true,
          loadMcp: profile.loadMcp === true,
          mcpServers: structuredClone(profile.mcpServers ?? []),
          appendSystemPrompt: [...appendSystemPrompt],
          builtinTools: [...builtinTools],
          toolPolicy,
          loadSkills: profile.loadSkills,
          loadExtensions: profile.loadExtensions,
          skills: profile.skills ?? profile.loadSkills,
          extensions: profile.extensions ?? profile.loadExtensions,
          ...(promptPlan.exactSystemPrompt !== undefined ? { exactSystemPrompt: promptPlan.exactSystemPrompt } : {}),
        },
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };
      sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, metadata);
      sessionManager.appendSessionInfo(metadata.description);

      const parentModel = parent.inner.model as ReturnType<ModelRuntime["getModel"]>;
      const { session: inner } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: requestedModel?.model ?? parentModel,
        ...(thinking ? { thinkingLevel: thinking } : {}),
        noTools: "builtin",
        excludeTools: subagentToolExclusions(builtinTools),
      });
      persistChildSession(sessionManager);
      // Public loadout API, not tools' immutable hard allowlist. Preserve extension
      // exposure/defaultActive; never force hidden/codemode/deferred tools active.
      inner.setActiveToolsByName([...new Set([...builtinTools, ...inner.getActiveToolNames()])]);
      // Handle rejection at registration, even if this run remains queued or is cancelled.
      // Keep the error as data until execution so a failed bind never admits a prompt.
      const ready = Promise.resolve(dependencies.registerSession(inner, {
        ...(promptPlan.exactSystemPrompt !== undefined
          ? { exactSystemPrompt: promptPlan.exactSystemPrompt }
          : {}),
        chatOnly,
        mcpHost: services.mcpHost,
      })).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      const initialRun: SubagentRunInfo = {
        sessionId: inner.sessionId,
        sessionPath: inner.sessionFile ?? sessionManager.getSessionFile() ?? "",
        parentSessionId,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: metadata.description,
        task: request.task,
        runInBackground,
        status: "queued",
        createdAt,
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };

      return dispatchRun({
        initialRun,
        parentSessionId,
        manager: sessionManager,
        inner,
        ready,
        task: delegatedTask,
        turnLimit,
        runInBackground,
        signal: request.signal,
        onUpdate: request.onUpdate,
        cleanup: () => cleanupWorktree(parent.cwd, isolatedWorktree),
      });
    } catch (error) {
      if (isolatedWorktree) {
        try { await removeWorktree(parent.cwd, isolatedWorktree.path); } catch { /* preserve setup failure and avoid force deletion */ }
      }
      throw error;
    }
  }

  async function resume(request: ResumeSubagentRequest): Promise<SubagentExecution> {
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? isBuiltInSubagentsEnabled;
    if (!enabled()) throw new Error("Pi Web built-in sub-agents are disabled");
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const existing = await get(request.sessionId);
    if (!existing) throw new Error(`Subagent not found: ${request.sessionId}`);
    if (existing.parentSessionId !== parentSessionId) throw new Error("Subagent does not belong to this parent session");
    if (existing.status === "running" || existing.status === "queued") throw new Error("Subagent is already running");
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    const sessionPath = existing.sessionPath || await dependencies.resolveSessionPath(request.sessionId);
    if (!sessionPath) throw new Error(`Subagent session file not found: ${request.sessionId}`);
    let wrapper = dependencies.getSession(request.sessionId);
    if (!wrapper?.isAlive()) {
      wrapper = await dependencies.reopenSession(request.sessionId, sessionPath, { parentModelRuntime: childModelRuntime(parent) });
    }
    if (!wrapper.isAlive()) throw new Error("Subagent session is no longer available");
    if (wrapper.isRunning()) throw new Error("Subagent is already running");
    // Checked again after the awaits above: two parallel `resume` calls of one child both read it
    // settled, and the second would replace the first's stored run and prompt the session twice.
    // Nothing below awaits before dispatchRun() stores this run.
    if (getSubagentRuns().has(request.sessionId)) throw new Error("Subagent is already running");
    refuseWriteCapableChild(request.parentContext, existing.profile, () => {
      const resources = readSubagentSessionResources(wrapper.inner.sessionManager.getEntries());
      // An inactive tool in the frozen loadout can be reactivated by a child extension. Do not
      // infer that a write-capable role became read-only from a transient active-tool view.
      return [...new Set([...(resources?.tools ?? []), ...wrapper.inner.getActiveToolNames()])];
    });
    // Refuse before queuing or renaming: an isolated child's worktree may have been removed,
    // and a run in the missing folder would only let its tools fail (or recreate it outside git).
    // The error reaches the model, so it also says what to do instead.
    if (!existsSync(wrapper.cwd)) throw new Error(`Directory does not exist: ${wrapper.cwd}. Start a new subagent instead.`);

    const runInBackground = request.runInBackground ?? existing.runInBackground;
    const initialRun: SubagentRunInfo = {
      ...existing,
      parentToolCallId: request.parentToolCallId,
      task: request.task,
      description: request.description.trim() || existing.description,
      runInBackground,
      status: "queued",
      completedAt: undefined,
      result: undefined,
      error: undefined,
      // Resume removes no worktree: this run's result says only whether it is still there.
      worktreeCleanupError: undefined,
      worktreeExists: undefined,
      resumed: true,
    };
    const manager = wrapper.inner.sessionManager;
    // A spawn names the child after its description; a resume with a new one renames it (#1735),
    // through `setSessionName()` as pi's `/name` does, since the wrapper holds the session.
    const resumedDescription = request.description.trim();
    if (resumedDescription && resumedDescription !== manager.getSessionName()) {
      wrapper.inner.setSessionName(resumedDescription);
    }
    return dispatchRun({
      initialRun,
      parentSessionId,
      manager,
      inner: wrapper.inner as unknown as TurnLimitedSession,
      session: wrapper,
      task: request.task,
      // Only the turn budget reads the current profile; model and authorization stay frozen.
      turnLimit: resolveSubagentProfile(parent.cwd, existing.profile)?.maxTurns,
      runInBackground,
      signal: request.signal,
      onUpdate: request.onUpdate,
    });
  }

  async function get(sessionId: string): Promise<SubagentRunInfo | null> {
    const stored = getSubagentRuns().get(sessionId);
    if (stored) return stored.run;
    const wrapper = dependencies.getSession(sessionId);
    if (wrapper?.isAlive()) {
      const run = readSubagentRun(
        wrapper.inner.sessionManager.getEntries(),
        sessionId,
        wrapper.sessionFile,
      );
      if (run && wrapper.isRunning()) return { ...run, status: "running" };
      if (run) return settleOrphanedRun(run);
    }
    const sessionPath = await dependencies.resolveSessionPath(sessionId);
    if (!sessionPath) return null;
    const manager = SessionManager.open(sessionPath);
    const run = readSubagentRun(manager.getEntries(), sessionId, sessionPath);
    return run && settleOrphanedRun(run);
  }

  async function steer(sessionId: string, message: string): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw refusal("Subagent is not running", 409);
    if (getSubagentRuns().get(sessionId)?.turnLimitReached) throw refusal("Subagent reached its turn limit and is stopping; resume it to continue", 409);
    if (!message.trim()) throw refusal("Steering message is required", 400);
    await wrapper.inner.steer(message.trim());
  }

  async function notifyParent(run: SubagentRunInfo): Promise<void> {
    const pending = { sessionId: run.sessionId, parentSessionId: run.parentSessionId, completedAt: run.completedAt, since: Date.now() };
    const notifications = getParentNotifications();
    notifications.add(pending);
    try {
      await deliverParentNotification(run, () => notifications.delete(pending));
    } finally {
      notifications.delete(pending);
    }
  }

  async function deliverParentNotification(run: SubagentRunInfo, onTurnStarted: () => void): Promise<void> {
    if (takeResultConsumed(run)) return;
    let parent = dependencies.getSession(run.parentSessionId);
    if (!parent?.isAlive()) {
      const sessionFile = await dependencies.resolveSessionPath(run.parentSessionId);
      if (!sessionFile) throw new Error(`Parent session not found: ${run.parentSessionId}`);
      parent = await dependencies.reopenSession(run.parentSessionId, sessionFile);
    }
    await parent.waitUntilReady();
    await deliverReport(parent, run, onTurnStarted);
  }

  /** Steer after the tool batch, or wake an idle parent if its run never took the report. */
  function deliverReport(parent: HostSession, run: SubagentRunInfo, onTurnStarted: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let steerOffer: SteerOffer | undefined;
      const watch: { stop?: () => void } = {};
      const stopListening = () => {
        settled = true;
        if (steerOffer) parentSteerOffers.get(parent.inner)?.delete(steerOffer);
        watch.stop?.();
      };
      const tryIdle = () => {
        if (settled) return;
        try {
          if (!parent.isAlive()) throw new Error(`Parent session is no longer available: ${run.parentSessionId}`);
          // Don't start a report run ahead of a delegated prompt waiting for admission, or
          // outside the limiter while a delegated run is finalizing its result.
          if (parent.isRunning() || getSubagentRuns().has(run.parentSessionId)) return;
          stopListening();
          // With no explicit Recall of the offer, only at idle is it safe to retry a report
          // without a matching message_end. A polled report might still be in flight otherwise.
          if (steerOffer && !steerOffer.recalled) removeUnpolledReport(parent, run);
          if (takeResultConsumed(run)) return resolve();
          // Check idle and claim the wake-up in the same stack, with no await between them.
          const delivery = parent.inner.sendCustomMessage(parentNotificationMessage(run), { deliverAs: "followUp", triggerTurn: true });
          if (parent.isRunning()) onTurnStarted();
          void delivery.then(resolve, reject);
        } catch (error) {
          stopListening();
          reject(error);
        }
      };
      tryIdle();
      if (settled) return;
      const unsubscribe = parent.inner.subscribe((event) => {
        if (settled) return;
        if (event.type === "message_end" && isParentNotificationFor(event.message, run)) {
          stopListening();
          onTurnStarted();
          return resolve();
        }
        if (event.type !== "turn_end" || (steerOffer && !steerOffer.recalled)) return;
        // get_subagent_result has returned by the end of its tool batch. Recheck its mark
        // before queueing the custom steer, which never appears in the composer's queue rows.
        if (takeResultConsumed(run)) {
          stopListening();
          return resolve();
        }
        if (!canSteerAfterTurn(parent, run.parentSessionId, event.message)) return;
        const offer = { run };
        steerOffer = offer;
        let offers = parentSteerOffers.get(parent.inner);
        if (!offers) parentSteerOffers.set(parent.inner, offers = new Set());
        offers.add(offer);
        void parent.inner.sendCustomMessage(parentNotificationMessage(run), { deliverAs: "steer" }).catch((error) => {
          offers.delete(offer);
          if (steerOffer === offer) steerOffer = undefined;
          console.error("[pi-web] failed to steer subagent completion:", error instanceof Error ? error.message : error);
        });
      });
      // pi splices its listener array; defer unsubscription so other reports see the event.
      if (settled) return queueMicrotask(unsubscribe);
      const idleCheck = setInterval(tryIdle, PARENT_IDLE_POLL_MS);
      watch.stop = () => {
        clearInterval(idleCheck);
        queueMicrotask(unsubscribe);
      };
    });
  }

  function stopDelegatedRun(sessionId: string, parentSessionId: string): SubagentExecution {
    const stored = getSubagentRuns().get(sessionId);
    if (!stored || stored.settling || (stored.run.status !== "queued" && stored.run.status !== "running")) {
      throw refusal(`No active delegated run: ${sessionId}`, 409);
    }
    if (stored.run.parentSessionId !== parentSessionId) {
      throw refusal(`Subagent ${sessionId} was not started by this session.`, 409);
    }
    // Do not use the session-level Stop here. It can stop a user's own chat turn.
    // Check ownership and request cancellation in one stack; the returned promise never
    // follows a later resume of the same session ID.
    const { run, completion } = stored;
    if (!stored.abortRequested) {
      stored.abortRequested = true;
      if (run.status === "queued") stored.cancelQueued?.();
      else stored.promptController?.abort();
    }
    return { run, completion };
  }

  async function abort(sessionId: string): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    const stored = getSubagentRuns().get(sessionId);
    if (stored?.run.status === "queued") {
      stored.abortRequested = true;
      if (!stored.cancelQueued?.()) throw refusal("Subagent is no longer queued", 409);
      return;
    }
    // The controller owns a running slot while binding, before the SDK is streaming.
    if (!wrapper?.isAlive() || (!wrapper.isRunning() && stored?.run.status !== "running")) throw refusal("Subagent is not running", 409);
    if (stored) stored.abortRequested = true;
    await abortDelegated(wrapper, wrapper.inner, stored);
  }

  function settleDirectTurn(sessionId: string, aborted: boolean, fromIndex = 0): void {
    // A run in the map records its own result, and a settled run keeps its report.
    if (getSubagentRuns().has(sessionId)) return;
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive()) return;
    const manager = wrapper.inner.sessionManager;
    const run = readSubagentRun(manager.getEntries(), sessionId, wrapper.sessionFile);
    if (!run || (run.status !== "running" && run.status !== "queued")) return;
    const stop = lastAssistantOutcome(manager, fromIndex);
    const text = stop?.text;
    recordResult(manager, {
      ...run,
      status: aborted || stop?.aborted ? "aborted" : stop?.error ? "failed" : "completed",
      completedAt: new Date().toISOString(),
      ...(text ? { result: text } : {}),
      ...(!aborted && stop?.error ? { error: stop.error } : {}),
    });
    dependencies.invalidateSessionList();
  }

  return {
    extensionRuntime: { start, resume, get, steer, stopDelegatedRun, notifyParent, markResultConsumed },
    get,
    steer,
    abort,
    settleDirectTurn,
  };
}
