import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthorizationError } from "@/server/access/authorize";
import { MissingOrganizationError } from "@/server/access/context";
import { getAuthenticatedUser } from "@/server/auth/session";
import { PdvEventService } from "@/server/pdv/events/event-service";
import { eventCreateSchema } from "@/server/pdv/events/schemas";

const createRequest = z.object({
  input: eventCreateSchema,
  key: z.string().trim().min(8).max(200),
});

export async function GET() {
  try {
    if (!(await getAuthenticatedUser())) {
      return NextResponse.json({
        ok: false, data: null, error: "Entre novamente para consultar os eventos.",
      }, { status: 401 });
    }
    const data = await PdvEventService.load();
    return NextResponse.json({ ok: true, data, error: null }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return NextResponse.json({
      ok: false, data: null, error: "Não foi possível carregar os eventos. A venda normal continua disponível.",
    }, { status: error instanceof AuthorizationError || error instanceof MissingOrganizationError ? 403 : 500 });
  }
}

export async function POST(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") {
    return createFailure("A origem da solicitação é inválida.", 403);
  }
  // A cross-origin browser request with this content type requires a CORS preflight.
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return createFailure("Formato de solicitação inválido.", 415);
  }

  const body = createRequest.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return createFailure("Confira as datas, o motivo do fechamento e as quantidades dos produtos.", 400);
  }

  try {
    if (!(await getAuthenticatedUser())) {
      return createFailure("Entre novamente para salvar o evento.", 401);
    }
    const id = await PdvEventService.create(body.data.input, body.data.key);
    return NextResponse.json({ ok: true, id, error: null }, { status: 201 });
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof MissingOrganizationError) {
      return createFailure("Sua conta não tem permissão para cadastrar eventos nesta unidade.", 403);
    }
    return createFailure("Não foi possível salvar. Confira os dados ou tente novamente com os mesmos dados.", 422);
  }
}

function createFailure(error: string, status: number) {
  return NextResponse.json({ ok: false, id: null, error }, { status });
}
