import type { SessionInfo } from "@/lib/types";

/**
 * Overlay a catalogue row onto the session already on screen.
 *
 * Catalogue rows omit optional keys instead of setting them to undefined, so a
 * plain spread can never clear one that stopped being true: a hydrated row drops
 * `detailsPending`, a session that left a worktree drops `branch`/`isWorktree`,
 * and a fork whose parent went away drops `relation`. Reset those from the
 * refreshed row explicitly. Locally applied fields such as an auto-generated
 * title still survive until the next listing carries them.
 */
export function mergeCatalogRow(current: SessionInfo, refreshed: SessionInfo): SessionInfo {
  return {
    ...current,
    ...refreshed,
    detailsPending: refreshed.detailsPending,
    relation: refreshed.relation,
    branch: refreshed.branch,
    isWorktree: refreshed.isWorktree,
  };
}

type CatalogActivity = {
  checkedAfterInitialLoad: boolean;
  deferredCompletion: boolean;
};

/** Do not let activity reloads supersede the initial summary request. */
export function checkCatalogActivity(previous: CatalogActivity, options: {
  loading: boolean;
  hasBackgroundCompletion: boolean;
  runningSessionIds: ReadonlySet<string>;
  newlyRunningSessionIds: readonly string[];
  listedSessionIds: ReadonlySet<string>;
}): { shouldReload: boolean; next: CatalogActivity } {
  const hasCompletion = previous.deferredCompletion || options.hasBackgroundCompletion;
  if (options.loading) {
    // A completed run won't be in the running set when the summary settles.
    return { shouldReload: false, next: { ...previous, deferredCompletion: hasCompletion } };
  }
  // Recheck the full running set against the first snapshot, then only new runs.
  const candidates = previous.checkedAfterInitialLoad ? options.newlyRunningSessionIds : options.runningSessionIds;
  let shouldReload = hasCompletion;
  if (!shouldReload) {
    for (const id of candidates) {
      if (!options.listedSessionIds.has(id)) {
        shouldReload = true;
        break;
      }
    }
  }
  return { shouldReload, next: { checkedAfterInitialLoad: true, deferredCompletion: false } };
}
