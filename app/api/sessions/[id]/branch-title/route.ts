import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { NextResponse } from "next/server";
import { suggestBranchTitle } from "@/lib/branch-title";
import { errorMessage, httpErrorStatus, refusal } from "@/lib/errors";
import { getLiveRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    if (req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      throw refusal("Expected a JSON branch ID", 400);
    }
    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || !("id" in body) || typeof body.id !== "string" || !body.id.trim()) {
      throw refusal("Expected a JSON branch ID", 400);
    }

    const { id } = await params;
    const session = getLiveRpcSession(id);
    if (!session) {
      if (!await resolveSessionPath(id)) throw refusal("Session not found", 404);
      throw refusal("The session is not active. Reopen it and try again.", 409);
    }
    await session.waitUntilReady?.();
    if (!session.isAlive()) throw refusal("The session was closed. Reopen it and try again.", 409);

    return NextResponse.json({ title: await suggestBranchTitle(session.inner as unknown as AgentSession, body.id) });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: httpErrorStatus(error) });
  }
}
