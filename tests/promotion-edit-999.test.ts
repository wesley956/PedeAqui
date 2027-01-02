import { beforeEach, describe, expect, it, vi } from "vitest";
import { PromotionService } from "@/server/promotions/promotion-service";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  authorize: vi.fn(),
  audit: vi.fn(),
  event: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: mocks.from }) }));
vi.mock("@/lib/supabase/public", () => ({ createPublicClient: vi.fn() }));
vi.mock("@/server/access/authorize", () => ({ authorize: mocks.authorize }));
vi.mock("@/server/audit/audit-service", () => ({ AuditService: { record: mocks.audit } }));
vi.mock("@/server/events/event-service", () => ({ EventService: { enqueue: mocks.event } }));

function query(data: unknown) {
  return {
    select: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
    then: (resolve: (result: { data: unknown; error: null }) => unknown) => resolve({ data, error: null }),
  };
}

const context = { organizationId: "org", storeId: "store", userId: "editor" };
const before = {
  id: "promotion",
  promotion_group_id: "campaign",
  product_id: "product",
  updated_at: "2026-11-20T00:00:00+00:00",
};
const schedule = { promotionalPriceCents: 1500, weekdays: [5, 5, 2], startsAt: "20:00", endsAt: "01:00" };

describe("scheduled promotion editing", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authorize.mockResolvedValue(context);
  });

  it("updates only the selected store's campaign and tracks deactivation", async () => {
    const update = query([{ ...before, active: false }]);
    mocks.from.mockReturnValueOnce(update);

    await expect(PromotionService.updateCampaignDetails("campaign", { campaignName: "  Jantar  ", active: false }))
      .resolves.toEqual(["product"]);

    expect(update.eq.mock.calls).toEqual([
      ["promotion_group_id", "campaign"], ["organization_id", "org"], ["store_id", "store"],
    ]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ campaign_name: "Jantar", active: false }));
    expect(mocks.audit).toHaveBeenCalledWith(context, expect.objectContaining({ action: "promotion.campaign_disabled" }));
  });

  it("edits an existing item with a scoped revision check and preserves its product", async () => {
    const lookup = query(before);
    const product = query({ price_cents: 2000 });
    const update = query({ ...before, promotional_price_cents: 1500 });
    mocks.from.mockReturnValueOnce(lookup).mockReturnValueOnce(product).mockReturnValueOnce(update);

    await expect(PromotionService.updateCampaignItem("promotion", before.updated_at, schedule)).resolves.toBe("product");

    expect(product.eq.mock.calls).toEqual([["id", "product"], ["organization_id", "org"], ["store_id", "store"]]);
    expect(product.is).toHaveBeenCalledWith("deleted_at", null);
    expect(update.eq.mock.calls).toEqual([
      ["id", "promotion"], ["organization_id", "org"], ["store_id", "store"], ["updated_at", before.updated_at],
    ]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      promotional_price_cents: 1500, weekdays: [2, 5], starts_at: "20:00", ends_at: "01:00",
    }));
    expect(update.update.mock.calls[0]?.[0]).not.toHaveProperty("product_id");
    expect(mocks.event).toHaveBeenCalledWith(context, expect.objectContaining({ type: "promotion.item_updated" }));
  });

  it("rejects a stale form before querying or writing the product", async () => {
    mocks.from.mockReturnValueOnce(query(before));
    await expect(PromotionService.updateCampaignItem("promotion", "old revision", schedule)).rejects.toThrow("A promoção mudou");
    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("does not write a promotion at or above the canonical price", async () => {
    mocks.from.mockReturnValueOnce(query(before)).mockReturnValueOnce(query({ price_cents: 1500 }));
    await expect(PromotionService.updateCampaignItem("promotion", before.updated_at, schedule)).rejects.toThrow("menor que o preço normal");
    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(mocks.event).not.toHaveBeenCalled();
  });
});
