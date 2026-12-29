import type { InlineExtension } from "@earendil-works/pi-coding-agent";

// Side chats use a hard SDK `tools` allow-list limited to their executable
// read-mostly tools (see `startRpcSession()` in lib/rpc-manager.ts). This
// extension is defense in depth: it blocks any direct or nested `tool_call`
// outside that exact list, including MCP-named tools the SDK might otherwise
// retain despite the list.

export const SIDE_TOOL_POLICY_EXTENSION_NAME = "pi-web-side-tool-policy";

export function sideToolBlockReason(toolName: string, runnable: readonly string[]): string {
  const runs = runnable.length > 0 ? `only runs ${runnable.join(", ")}` : "runs no tools";
  return `"${toolName}" was blocked: this side chat ${runs} (ADR 0007).`;
}

/**
 * The execution guard of a side chat's session. It blocks every call to a
 * tool outside `runnable` (`sideExecutableToolNames()`: the parent's pin or
 * recorded loadout, cut down to `SIDE_TOOLS` and shell-resolved) and lets the
 * rest through unchanged. The list is exact, not `SIDE_TOOLS`: a Read-only
 * parent grants no shell. The SDK tool list already restricts declarations;
 * nested calls (a tool calling another) also reach `tool_call`.
 */
export function createSideChatToolPolicyExtension(runnable: readonly string[]): InlineExtension {
  return {
    name: SIDE_TOOL_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (runnable.includes(event.toolName)) return undefined;
        return { block: true, reason: sideToolBlockReason(event.toolName, runnable) };
      });
    },
  };
}
