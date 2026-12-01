import type { PdvEventService } from "@/server/pdv/events/event-service";
import type { EventCreateInput } from "@/server/pdv/events/schemas";

type LoadResult =
  | { ok: true; data: Awaited<ReturnType<typeof PdvEventService.load>>; error: null }
  | { ok: false; data: null; error: string };

type CreateResult =
  | { ok: true; id: string; error: null }
  | { ok: false; id: null; error: string };

export async function loadPdvEvents(): Promise<LoadResult> {
  const response = await fetch("/api/pdv/events", { cache: "no-store", redirect: "error" });
  const result = await response.json();
  if (response.ok && result?.ok === true && Array.isArray(result.data?.events)) return result;
  if (!response.ok && result?.ok === false && typeof result.error === "string") return result;
  throw new Error("Resposta inválida ao carregar eventos.");
}

export async function createPdvEvent(input: EventCreateInput, key: string): Promise<CreateResult> {
  const response = await fetch("/api/pdv/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input, key }),
    redirect: "error",
  });
  const result = await response.json();
  if (response.ok && result?.ok === true && result.id === input.id) return result;
  if (!response.ok && result?.ok === false && typeof result.error === "string") return result;
  throw new Error("Resposta inválida ao salvar evento.");
}
