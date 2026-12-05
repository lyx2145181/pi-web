import { isThinkingLevel } from "@/lib/thinking-levels";
import type { SubagentProfile } from "@/lib/subagents";

// Settings › Agents' pure helpers, apart from the component so tests import them.

/** A profile as the editor holds it: where it is stored is not part of the draft. */
export type EditableProfile = Omit<SubagentProfile, "scope" | "filePath">;

/** The draft as compared for unsaved changes: tool order is not part of it. */
export function withSortedTools(profile: EditableProfile): EditableProfile {
  return { ...profile, tools: [...profile.tools].sort() };
}

/**
 * The model a profile reference names. It may end in pi's `:<thinking level>` (`provider/model:high`),
 * which the runtime reads as the model plus its level; a listed id that contains a colon matches whole.
 */
export function profileModelBase(reference: string, isListed: (reference: string) => boolean): string {
  if (isListed(reference)) return reference;
  const colon = reference.lastIndexOf(":");
  const level = reference.slice(colon + 1);
  return colon > 0 && isThinkingLevel(level) ? reference.slice(0, colon) : reference;
}

export function profileKey(profile: Pick<SubagentProfile, "scope" | "name">): string {
  return `${profile.scope}:${profile.name}`;
}
