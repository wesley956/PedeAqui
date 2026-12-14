import { beforeEach, describe, expect, it, vi } from "vitest";
import { PublicDiningService } from "@/server/dining/public-dining-service";
import { StoreModuleStateService } from "@/server/modules/store-module-state-service";

const { rpc, lookup, moduleAccess } = vi.hoisted(() => ({
  rpc: vi.fn(),
  lookup: vi.fn(),
  moduleAccess: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc }) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc, from: lookup }),
}));

const code = "a".repeat(30);
const table = { organization_id: "org", store_id: "store" };
const menu = {
  store: { slug: "teste", name: "Teste", logo_url: null },
  table: { code: "01", name: "Mesa 1", capacity: 2 },
  tab: null,
};
const round = { items: [{ productId: "00000000-0000-4000-8000-000000000001", quantity: 1, note: null, modifierIds: [] }] };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("public dining plan gates", () => {
  it("does not load the catalog or accept a round for a unit without the dining module", async () => {
    vi.spyOn(StoreModuleStateService, "isEnabledForPublicUse").mockImplementation(moduleAccess);
    moduleAccess.mockResolvedValue(false);
    rpc.mockResolvedValueOnce({ data: menu, error: null });
    const row = { select: () => row, eq: () => row, maybeSingle: async () => ({ data: table, error: null }) };
    lookup.mockReturnValue(row);

    await expect(PublicDiningService.load(code)).resolves.toBeNull();
    await expect(PublicDiningService.createRound(code, round, "round-test-key")).rejects.toThrow("Mesa QR indisponível");
    expect(moduleAccess).toHaveBeenCalledWith("org", "store", "dining");
    expect(lookup.mock.calls.map(([name]) => name)).toEqual(["tables", "tables"]);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("uses the active contract when the unit enables dining and preserves legacy access", async () => {
    vi.spyOn(StoreModuleStateService, "isEnabled").mockResolvedValue(true);
    const rows = {
      select: () => rows,
      eq: () => rows,
      limit: vi.fn().mockResolvedValueOnce({ data: [{ id: "subscription" }], error: null })
        .mockResolvedValueOnce({ data: [{ id: "subscription" }], error: null })
        .mockResolvedValueOnce({ data: [], error: null }),
    };
    lookup.mockReturnValue(rows);
    rpc.mockResolvedValueOnce({ data: { enabled: false }, error: null })
      .mockResolvedValueOnce({ data: { enabled: true }, error: null });

    await expect(StoreModuleStateService.isEnabledForPublicUse("org", "store", "dining")).resolves.toBe(false);
    await expect(StoreModuleStateService.isEnabledForPublicUse("org", "store", "dining")).resolves.toBe(true);
    await expect(StoreModuleStateService.isEnabledForPublicUse("org", "store", "dining")).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith("organization_entitlement_internal", expect.objectContaining({
      p_organization_id: "org", p_feature_key: "module.dining",
    }));
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
