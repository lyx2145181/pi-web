import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { branchTurns, buildBranchBook } from "./branch-routes";
import { refusal } from "./errors";
import { buildTitleTurnTranscript, generateTitleFromTranscript } from "./session-title";

export async function suggestBranchTitle(
  source: Pick<AgentSession, "agent" | "sessionManager">,
  id: string,
): Promise<string> {
  const { sessionManager } = source;
  const entries = sessionManager.getEntries();
  const book = buildBranchBook(entries, sessionManager.getLeafId());
  const mark = book?.marks.find(({ entryId }) => entryId === id);
  const routeId = mark?.routeId ?? id;
  const route = book?.routes.find(({ id }) => id === routeId);
  if (!route) throw refusal("Branch or saved point not found", 404);

  const target = mark ? { ...route, tipId: mark.entryId, turns: [mark.entryId] } : route;
  const transcript = buildTitleTurnTranscript(branchTurns(entries, target));
  if (!transcript) throw refusal(mark ? "This saved point has no complete text turn to name" :
    "This branch has no complete text turns to name", 409);

  const { title } = await generateTitleFromTranscript(source.agent, transcript, mark ? "saved point" : "branch");
  return title;
}
