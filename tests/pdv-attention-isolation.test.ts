import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ authorize: vi.fn(), rpc: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/server/access/authorize", () => ({ authorize: state.authorize }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: state.rpc }) }));
import { HumanAttentionAlertService } from "@/server/conversations/human-attention-alert-service";
import { GET } from "@/app/api/conversations/human-attention/route";
import { ModuleAccessService, ModuleUnavailableError } from "@/server/modules/module-access-service";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(ModuleAccessService, "require").mockResolvedValue({} as Awaited<ReturnType<typeof ModuleAccessService.require>>);
  state.rpc.mockReset().mockResolvedValue({ data: [{ id: "conversation", request_body: "Quero falar com uma pessoa" }], error: null });
  state.authorize.mockReset().mockResolvedValue({ storeId: "store-a", organizationId: "org-a" });
});
describe("human-attention snapshot without a PDV page refresh", () => {
  it("excludes legacy false explicit markers from repeated fallback", async () => {
    state.rpc.mockResolvedValue({ data: [
      { id: "false-rain", request_body: "Vcs estão atendendo devido à chuva?" },
      { id: "true-request", request_body: "3" },
      { id: "false-unknown", request_body: "não tem fim" },
    ], error: null });
    expect(await HumanAttentionAlertService.load()).toEqual({ count: 1, firstConversationId: "true-request" });
  });
  it("returns no banner target for no real requests", async () => {
    state.rpc.mockResolvedValue({ data: [], error: null });
    expect(await HumanAttentionAlertService.load()).toEqual({ count: 0, firstConversationId: null });
  });
  it("rejects malformed results instead of counting every paused conversation", async () => {
    state.rpc.mockResolvedValue({ data: null, error: null });
    await expect(HumanAttentionAlertService.load()).rejects.toThrow("Resposta inválida");
  });
  it("counts only the authenticated organization/store and returns the same queue", async () => {
    expect(await HumanAttentionAlertService.load()).toEqual({ count: 1, firstConversationId: "conversation" });
    expect(state.rpc).toHaveBeenCalledWith("conversation_customer_attention_candidates_internal", { p_organization_id: "org-a", p_store_id: "store-a" });
    expect(state.authorize).toHaveBeenCalledWith("conversations.view");
  });
  it("rejects a stale/foreign store before touching data", async () => {
    const response = await GET(new Request("https://test.invalid/api/conversations/human-attention?storeId=store-b"));
    expect(response.status).toBe(403);
    expect(state.rpc).not.toHaveBeenCalled();
  });
  it("fails closed for missing permission and does not leak internal errors", async () => {
    state.authorize.mockRejectedValue(new Error("secret authorization details"));
    const response = await GET(new Request("https://test.invalid/api/conversations/human-attention"));
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("secret");
  });
  it("does not load the queue when the plan excludes Conversations", async () => {
    vi.mocked(ModuleAccessService.require).mockRejectedValueOnce(new ModuleUnavailableError("conversations", "not_in_plan"));
    const response = await GET(new Request("https://test.invalid/api/conversations/human-attention"));
    expect(response.status).toBe(403);
    expect(state.rpc).not.toHaveBeenCalled();
  });
  it("never caches a queue snapshot shared with other operators", async () => {
    const response = await GET(new Request("https://test.invalid/api/conversations/human-attention?storeId=store-a"));
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ storeId: "store-a", alert: { count: 1, firstConversationId: "conversation" } });
  });
});
