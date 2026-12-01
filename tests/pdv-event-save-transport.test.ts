import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/pdv/events/event-service", () => ({
  PdvEventService: { create: vi.fn() },
}));

vi.mock("@/server/auth/session", () => ({
  getAuthenticatedUser: vi.fn(async (): Promise<{ id: string; email: string | null } | null> => ({
    id: "operator", email: null,
  })),
}));

import { GET, POST } from "@/app/api/pdv/events/route";
import { createPdvEvent } from "@/features/pdv/events/event-requests";
import { getAuthenticatedUser } from "@/server/auth/session";
import { PdvEventService } from "@/server/pdv/events/event-service";

const input = {
  id: "86000000-0000-4000-8000-000000000001",
  name: "Feira de sábado",
  startsLocal: "2026-12-04T19:00",
  endsLocal: "2026-12-06T02:15",
  closeStore: true,
  closureReason: "A loja participará de evento",
  closureStartsLocal: "2026-12-04T19:00",
  closureEndsLocal: "2026-12-06T02:15",
  items: [{ productId: "86000000-0000-4000-8000-000000000004", quantity: 20 }],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("transporte do cadastro de eventos", () => {
  it("envia o cadastro e conserva os mesmos dados e chave ao repetir uma resposta perdida", async () => {
    vi.mocked(PdvEventService.create).mockResolvedValue(input.id);
    const fetchMock = vi.fn(async (_path: string, init: RequestInit): Promise<Response> =>
      POST(new Request("https://pedeaqui.test/api/pdv/events", init)));
    fetchMock.mockImplementationOnce(async () => new Response("Gateway timeout", { status: 504 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createPdvEvent(input, "event-key")).rejects.toThrow();
    await expect(createPdvEvent(input, "event-key")).resolves.toEqual({
      ok: true, id: input.id, error: null,
    });
    expect(fetchMock.mock.calls[0]).toEqual(fetchMock.mock.calls[1]);
    expect(PdvEventService.create).toHaveBeenCalledExactlyOnceWith(input, "event-key");
  });

  it("devolve uma resposta de sessão expirada para a listagem e o cadastro", async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    expect((await GET()).status).toBe(401);
    const response = await POST(new Request("https://pedeaqui.test/api/pdv/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input, key: "event-key" }),
    }));

    expect(response.status).toBe(401);
    expect(PdvEventService.create).not.toHaveBeenCalled();
  });

  it("rejeita uma solicitação de outra origem antes de chamar o serviço", async () => {
    const response = await POST(new Request("https://pedeaqui.test/api/pdv/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-site" },
      body: JSON.stringify({ input, key: "event-key" }),
    }));

    expect(response.status).toBe(403);
    expect(PdvEventService.create).not.toHaveBeenCalled();
  });
});
