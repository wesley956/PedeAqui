import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  current: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ values: Record<string, unknown>; filters: Record<string, unknown> }>,
  config: async (): Promise<{ data: unknown; error: unknown }> => ({ data: null, error: null }),
  claim: async (): Promise<{ data: unknown; error: unknown }> => ({ data: [], error: null }),
  releaseError: false,
  fail: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({
  rpc: (name: string) => name === "print_agent_claim_internal" ? fixture.claim() : fixture.fail(name),
  from: (table: string) => {
    let values: Record<string, unknown> | undefined;
    const filters: Record<string, unknown> = {};
    const builder = {
      select: () => builder, in: () => builder, maybeSingle: () => builder,
      eq: (key: string, value: unknown) => { filters[key] = value; return builder; },
      // Intentionally ignore cancellation: a late upstream must never deliver or mutate a new lease.
      abortSignal: () => builder,
      update: (input: Record<string, unknown>) => { values = input; return builder; },
      then: (resolve: (result: unknown) => unknown, reject: (error: unknown) => unknown) => {
        const result = async () => {
          if (values) {
            fixture.updates.push({ values, filters: { ...filters } });
            if (fixture.releaseError) return { data: null, error: new Error("offline") };
            for (const row of fixture.current) if (Object.entries(filters).every(([key, value]) => row[key] === value)) Object.assign(row, values);
            return { data: null, error: null };
          }
          if (table === "store_print_preferences") return fixture.config();
          return { data: table === "printers" ? [{ id: "printer", name: "QA", connection_type: "system", connection_address: "QA", paper_width_mm: 80 }] : [], error: null };
        };
        return result().then(resolve, reject);
      },
    };
    return builder;
  },
}) }));
vi.mock("@/server/access/authorize", () => ({ authorize: vi.fn() }));
vi.mock("@/server/audit/audit-service", () => ({ AuditService: {} }));
import { PrintQueueService } from "@/server/printing/print-queue-service";
import { PrintClaimPreparationError, printClaimPreparationBudgetMs } from "@/server/printing/claim-preparation";

const agent = { id: "agent", organization_id: "org", store_id: "store", name: "QA" };
const job = () => ({ id: "job", organization_id: "org", store_id: "store", printer_id: "printer", order_id: "order", status: "processing", claimed_by_agent_id: "agent", attempts: 1, processing_at: "2026-12-10T00:04:59Z", lease_expires_at: "2026-12-10T00:06:29Z", copies: 1, document_type: "counter", rendered_content: "2x Frango", text_size: "large", line_spacing: "wide" });
beforeEach(() => {
  vi.useFakeTimers();
  fixture.jobs = [job()]; fixture.current = structuredClone(fixture.jobs); fixture.updates = [];
  fixture.claim = async () => ({ data: structuredClone(fixture.jobs), error: null });
  fixture.config = async () => ({ data: null, error: null });
  fixture.releaseError = false; fixture.fail.mockReset(); fixture.fail.mockResolvedValue({ data: {}, error: null });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("print claim preparation before installed agents time out", () => {
  it("keeps successful documents, quantities and style and does not release delivered jobs", async () => {
    const result = await PrintQueueService.claim(agent);
    expect(result).toMatchObject([{ id: "job", renderedContent: "2x Frango", textSize: "large", lineSpacing: "wide", copies: 1 }]);
    expect(fixture.updates).toEqual([]);
    expect(fixture.current[0]!.status).toBe("processing");
  });

  it("releases an undelivered reservation on a config error instead of waiting 90 seconds", async () => {
    fixture.config = async () => ({ data: null, error: new Error("upstream unavailable") });
    await expect(PrintQueueService.claim(agent)).rejects.toBeInstanceOf(PrintClaimPreparationError);
    expect(fixture.current[0]!).toMatchObject({ status: "pending", claimed_by_agent_id: null, lease_expires_at: null, processing_at: null, attempts: 1 });
    expect(fixture.updates[0]!.filters).toEqual({ organization_id: "org", store_id: "store", id: "job", status: "processing", claimed_by_agent_id: "agent", attempts: 1, processing_at: "2026-12-10T00:04:59Z" });
    expect(fixture.fail).not.toHaveBeenCalled();
  });

  it("cuts an 8-second upstream stall before the 8-second client timeout, even if upstream ignores abort", async () => {
    fixture.config = () => new Promise(resolve => setTimeout(() => resolve({ data: null, error: null }), 8000));
    const result = PrintQueueService.claim(agent);
    const rejected = expect(result).rejects.toBeInstanceOf(PrintClaimPreparationError);
    await vi.advanceTimersByTimeAsync(printClaimPreparationBudgetMs);
    await rejected;
    expect(fixture.current[0]!.status).toBe("pending");
    expect(fixture.updates).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fixture.updates).toHaveLength(1);
    expect(fixture.fail).not.toHaveBeenCalled();
  });

  it.each(["new_attempt", "new_agent", "printed", "cancelled"])("never releases a reservation whose ownership changed: %s", async (change) => {
    fixture.config = async () => {
      Object.assign(fixture.current[0]!, change === "new_attempt" ? { attempts: 2, processing_at: "2026-12-10T00:06:33Z" } : change === "new_agent" ? { claimed_by_agent_id: "other-agent" } : { status: change });
      return { data: null, error: new Error("upstream") };
    };
    await expect(PrintQueueService.claim(agent)).rejects.toBeInstanceOf(PrintClaimPreparationError);
    expect(fixture.current[0]!.lease_expires_at).toBe("2026-12-10T00:06:29Z");
    expect(fixture.current[0]!.claimed_by_agent_id).not.toBeNull();
  });

  it("also releases a claim RPC that commits after the response deadline", async () => {
    fixture.claim = () => new Promise(resolve => setTimeout(() => resolve({ data: fixture.jobs, error: null }), 6000));
    const result = PrintQueueService.claim(agent);
    const rejected = expect(result).rejects.toBeInstanceOf(PrintClaimPreparationError);
    await vi.advanceTimersByTimeAsync(6000); await rejected;
    expect(fixture.current[0]!.status).toBe("pending");
  });

  it("preserves the existing failure/fallback RPC ownership when a printer is missing", async () => {
    fixture.jobs[0]!.printer_id = "missing-printer";
    expect(await PrintQueueService.claim(agent)).toEqual([]);
    expect(fixture.fail).toHaveBeenCalledExactlyOnceWith("print_agent_fail_internal");
    expect(fixture.updates).toEqual([]);
  });

  it("does not release jobs while their existing failure RPC is still in flight", async () => {
    fixture.jobs[0]!.printer_id = "missing-printer";
    fixture.fail.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ data: {}, error: null }), 8000)));
    const result = PrintQueueService.claim(agent);
    const rejected = expect(result).rejects.toBeInstanceOf(PrintClaimPreparationError);
    await vi.advanceTimersByTimeAsync(printClaimPreparationBudgetMs); await rejected;
    expect(fixture.updates).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fixture.fail).toHaveBeenCalledTimes(1);
    expect(fixture.updates).toEqual([]);
  });

  it("leaves the existing reservation as the fallback when release itself fails", async () => {
    fixture.config = async () => ({ data: null, error: new Error("upstream") }); fixture.releaseError = true;
    await expect(PrintQueueService.claim(agent)).rejects.toBeInstanceOf(PrintClaimPreparationError);
    expect(fixture.current[0]!.status).toBe("processing");
    expect(console.warn).toHaveBeenCalledWith("print_claim_preparation_retry", expect.objectContaining({ releaseFailures: 1 }));
  });

  it("starts no new reservation when authentication/maintenance already consumed the deadline", async () => {
    const claim = vi.fn(fixture.claim); fixture.claim = claim;
    await expect(PrintQueueService.claim(agent, 5, Date.now() - 1)).rejects.toBeInstanceOf(PrintClaimPreparationError);
    expect(claim).not.toHaveBeenCalled();
  });
});
