import { describe, expect, it } from "vitest";
import { validateModifierSelection, projectedUnitPriceCents, type PosProduct } from "@/features/pdv/model";
import { renderPrintDocument } from "@/server/printing/templates";
import { posSaleItemSchema } from "@/server/pdv/schemas";
const chicken = "00000000-0000-4000-8000-000000000001";
const pepperoni = "00000000-0000-4000-8000-000000000002";
const product: PosProduct = { id: "00000000-0000-4000-8000-000000000003", categoryId: null, name: "Combo", description: null, sku: null, barcode: null, priceCents: 2000, modifierGroups: [{ id: "flavors", selectionMode: "quantity_per_option", name: "Sabores", minSelection: 2, maxSelection: 2, required: true, sortOrder: 0, modifiers: [{ id: chicken, name: "Frango", priceCents: 150 }, { id: pepperoni, name: "Calabresa", priceCents: 0 }] }] };
describe("PDV repeated flavors", () => {
  it("accepts two of the same flavor and charges both", () => {
    expect(validateModifierSelection(product, [chicken, chicken]).valid).toBe(true);
    expect(projectedUnitPriceCents(product, [chicken, chicken])).toBe(2300);
    expect(posSaleItemSchema.parse({ productId: product.id, quantity: 1, modifierIds: [chicken, chicken] }).modifierIds).toEqual([chicken, chicken]);
  });
  it("preserves distinct and legacy group rules", () => {
    for (const selectionMode of [undefined, "distinct_choices", "equal_split_options"]) {
      const distinct = { ...product, modifierGroups: product.modifierGroups.map(group => ({ ...group, selectionMode })) };
      expect(validateModifierSelection(distinct, [chicken, chicken]).valid).toBe(false);
      expect(validateModifierSelection(distinct, [chicken, pepperoni]).valid).toBe(true);
    }
  });
  it("prints the total flavors to prepare across multiple combos", () => {
    for (const width of [58, 80]) {
      const text = renderPrintDocument({
        order: { id: "qa", display_number: 1, channel: "pdv", fulfillment_type: "pickup", subtotal_cents: 4600, discount_cents: 0, delivery_fee_cents: 0, total_cents: 4600, created_at: "2026-12-09T22:00:00Z" },
        station: { id: "qa", name: "Cozinha", code: "qa", kind: "production" },
        items: [{ name: "Combo", quantity: 2, modifiers: [{ group: "Sabores", name: "Frango", quantity: 2 }] }],
      }, "kitchen", width);
      expect(text).toContain("2x Combo");
      expect(text).toContain("4x Frango");
      expect(text).toContain("TOTAL PARA FRITAR: 4");
    }
  });
  it("accepts mixed flavors and preserves their prices", () => {
    expect(validateModifierSelection(product, [chicken, pepperoni]).valid).toBe(true);
    expect(projectedUnitPriceCents(product, [chicken, pepperoni])).toBe(2150);
  });
  it("rejects incomplete, excessive and unknown selections", () => {
    for (const ids of [[chicken], [chicken, chicken, chicken], [chicken, "unknown"]]) expect(validateModifierSelection(product, ids).valid).toBe(false);
    expect(posSaleItemSchema.safeParse({ productId: product.id, quantity: 1, modifierIds: Array(41).fill(chicken) }).success).toBe(false);
  });
});
