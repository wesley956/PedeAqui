import type { RealtimeChannel } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { applyOperationalRowEvent } from "@/features/operations/use-operational-realtime";
import { subscribeRealtimeChannel } from "@/lib/supabase/realtime";
import { safeProductMetadata } from "@/server/product-experience/contracts";

type Row = { id: string; created_at: string; order_status: string; value: number };
const active = (row: Row) => row.order_status !== "completed";
const row = (id: string, value: number, orderStatus = "confirmed"): Row => ({ id, value, order_status: orderStatus, created_at: `2026-09-01T00:00:0${value}.000Z` });

describe("realtime operacional resiliente", () => {
  it("atualiza somente a entidade recebida sem duplicar cartões", () => {
    const original = [row("a", 1), row("b", 2)];
    const updated = applyOperationalRowEvent(original, "UPDATE", row("a", 3), active);
    expect(updated).toHaveLength(2);
    expect(updated.find((item) => item.id === "a")?.value).toBe(3);
    expect(updated.find((item) => item.id === "b")).toBe(original[1]);
  });

  it("remove da fila quando o pedido deixa de ser operacional", () => {
    expect(applyOperationalRowEvent([row("a", 1)], "UPDATE", row("a", 2, "completed"), active)).toEqual([]);
  });

  it("ativa o caminho degradado quando o navegador recusa o WebSocket antes de assinar", () => {
    const browserError = new Error("WebSocket not available: The operation is insecure.");
    const subscribe = vi.fn(() => { throw browserError; });
    const onStatus = vi.fn();
    subscribeRealtimeChannel({ subscribe } as unknown as RealtimeChannel, onStatus);
    expect(onStatus).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenCalledWith("CHANNEL_ERROR", browserError);
  });

  it("possui reconciliação periódica, fallback e estados visíveis", () => {
    const hook = readFileSync("src/features/operations/use-operational-realtime.tsx", "utf8");
    expect(hook).toContain("reconcileEveryMs = 60_000");
    expect(hook).toContain("degradedReconcileMs = 15_000");
    expect(hook).toContain('"connecting" | "connected" | "degraded"');
    expect(hook).toContain('window.addEventListener("online"');
    expect(hook).toContain('document.addEventListener("visibilitychange"');
  });

  it("aplica pedidos diretamente e resolve apenas uma projeção da cozinha", () => {
    const manager = readFileSync("src/features/orders/order-manager-board.tsx", "utf8");
    const kitchen = readFileSync("src/features/kitchen/kitchen-board.tsx", "utf8");
    expect(manager).toContain("useOperationalRealtime");
    expect(manager).not.toContain("router.refresh();");
    expect(kitchen).toContain("resolveKitchenRealtimeOrderAction");
    expect(kitchen).toContain("key={order.id}");
  });
  it("ignora callbacks do canal descartado e preserva o contexto categorizado de conexão", () => {
    const hook = readFileSync("src/features/operations/use-operational-realtime.tsx", "utf8");
    expect(hook).toMatch(/disposed = true;[\s\S]*removeChannel\(channel\)/);
    expect(hook).toMatch(/await resolver\.current\(raw\)[\s\S]*?if \(disposed\) return;/);
    expect(hook).toContain('case "CHANNEL_ERROR": updateStatus("degraded", "channel_error")');
    expect(hook).toContain('case "TIMED_OUT": updateStatus("degraded", "timed_out")');
    expect(hook).toContain('case "CLOSED": updateStatus("degraded", "closed")');
    expect(safeProductMetadata("px.realtime.connection", {
      reason: "timed_out", browser_online: true, visibility: "hidden", error_message: "raw provider error",
    })).toEqual({ reason: "timed_out", browser_online: true, visibility: "hidden" });
  });

  it("preserva o helper de assinatura e inicia cada canal em connecting", () => {
    const hook = readFileSync("src/features/operations/use-operational-realtime.tsx", "utf8");
    expect(hook).toContain('subscribeRealtimeChannel(channel, (next) =>');
    expect(hook).toContain('statusRef.current = "connecting"');
    expect(hook).toMatch(/queueMicrotask\(\(\) => \{\s*if \(disposed \|\| statusRef\.current !== "connecting"\) return;\s*setStatus\("connecting"\);\s*\}\);/);
    expect(hook).not.toMatch(/statusRef\.current = "connecting";\s*setStatus\("connecting"\)/);
    expect(hook).toContain('if (!disposed && navigator.onLine) router.refresh()');
    expect(hook).toContain('if (statusRef.current === "connected") reconcile()');
    expect(hook).toContain('if (statusRef.current !== "connected") reconcile()');
  });
});
