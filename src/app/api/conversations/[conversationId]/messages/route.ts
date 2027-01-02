import { AuthorizationError } from "@/server/access/authorize";
import { InboxIntelligenceService } from "@/server/conversations/inbox-intelligence-service";
import { ModuleUnavailableError } from "@/server/modules/module-access-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> },
) {
  const { conversationId } = await params;
  const url = new URL(request.url);
  const before = url.searchParams.get("before");
  const after = url.searchParams.get("after");

  if (before && after) {
    return Response.json(
      { error: "Use somente uma direção de paginação por vez." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const page = await InboxIntelligenceService.loadMessagePage(conversationId, { before, after });
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (!(error instanceof AuthorizationError || error instanceof ModuleUnavailableError)) throw error;
    return Response.json(
      { error: "Conversa indisponível para esta unidade." },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
