import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { BRANCH_ENTRY, buildBranchBook, prepareBranchAction } from "./branch-routes";
import { errorMessage, refusal } from "./errors";

export { BRANCH_ENTRY };

export function assertPromptBranch(
  manager: Pick<SessionManager, "getEntries" | "getLeafId">,
  expectedBranchId: unknown,
): void {
  if (expectedBranchId === undefined) return;
  if (typeof expectedBranchId !== "string" || !expectedBranchId) {
    throw refusal("expectedBranchId must be a non-empty string", 400);
  }
  if (buildBranchBook(manager.getEntries(), manager.getLeafId())?.current !== expectedBranchId) {
    throw refusal("The session branch has changed; the message was not sent", 409);
  }
}

export function checkedBranchAction(
  manager: Pick<SessionManager, "getEntries" | "getLeafId" | "getEntry">,
  command: Record<string, unknown>,
): ReturnType<typeof prepareBranchAction> {
  const expectedLeafId = command.expectedLeafId;
  if (typeof expectedLeafId !== "string" || !expectedLeafId) {
    throw refusal("expectedLeafId must be a non-empty string", 400);
  }
  const leafId = manager.getLeafId();
  // Binding an idle wrapper can append its initial model/thinking setting
  // after the page read. Only cross those non-conversational settings, never
  // another page's branch cursor, a message, or an extension entry.
  let visibleLeaf = leafId;
  while (visibleLeaf && visibleLeaf !== expectedLeafId) {
    const entry = manager.getEntry(visibleLeaf);
    if (entry?.type !== "thinking_level_change" && entry?.type !== "model_change" && entry?.type !== "session_info") break;
    visibleLeaf = entry.parentId;
  }
  if (expectedLeafId !== visibleLeaf) throw refusal("The session leaf has changed", 409);
  const book = buildBranchBook(manager.getEntries(), leafId);
  if (!book) throw refusal("There are no branches to manage in this session", 400);

  let prepared: ReturnType<typeof prepareBranchAction>;
  try {
    prepared = prepareBranchAction(book, command.action);
  } catch (error) {
    throw refusal(errorMessage(error), 400);
  }
  if (prepared.targetId !== null || prepared.data.kind === "create") {
    // Reject before leaving a position that pi cannot navigate back to.
    const source = leafId && manager.getEntry(leafId);
    if (source && (source.type === "custom_message" || (source.type === "message" && source.message.role === "user"))) {
      throw refusal("Finish the current turn before switching branches", 409);
    }
  }
  if (prepared.targetId !== null) {
    const entry = manager.getEntry(prepared.targetId);
    // pi treats user/custom messages as editor targets and would navigate to their parent.
    if (!entry || entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user")) {
      throw refusal("The branch target is not a navigable leaf", 400);
    }
  }
  return prepared;
}
