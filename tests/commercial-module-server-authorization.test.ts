import { afterEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@/server/access/permissions";
import { FinanceReadService } from "@/server/finance/finance-read-service";
import { FinanceService } from "@/server/finance/finance-service";
import { InventoryService } from "@/server/inventory/inventory-service";
import { RecipeService } from "@/server/inventory/recipe-service";
import { ModuleAccessService, ModuleUnavailableError } from "@/server/modules/module-access-service";

const { authorize, createAdminClient, context } = vi.hoisted(() => {
  const context = { organizationId: "organization", storeId: "store", userId: "owner" };
  return { context, authorize: vi.fn(async () => context), createAdminClient: vi.fn() };
});

vi.mock("server-only", () => ({}));
vi.mock("@/server/access/authorize", () => ({ authorize, AuthorizationError: Error }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("commercial module server authorization", () => {
  const itemId = "00000000-0000-4000-8000-000000000001";
  const operations = [
    { module: "finance", permission: "finance.view", call: () => FinanceReadService.load({ from: null, to: null }) },
    { module: "finance", permission: "finance.manage", call: () => FinanceService.createAccount({ name: "Conta teste", accountType: "bank" }) },
    { module: "inventory", permission: PERMISSIONS.INVENTORY_VIEW, call: () => InventoryService.load() },
    { module: "inventory", permission: PERMISSIONS.INVENTORY_ADJUST, call: () => InventoryService.reconcile({ inventoryItemId: itemId, countedQuantity: "1", reason: "Conferência" }) },
    { module: "inventory", permission: PERMISSIONS.RECIPES_MANAGE, call: () => RecipeService.createVersion({ targetType: "product", targetId: itemId, items: [{ inventoryItemId: itemId, quantity: "1" }] }) },
  ] as const;

  it.each(operations)("requires $module after the $permission permission", async ({ module, permission, call }) => {
    const denial = new ModuleUnavailableError(module, "not_in_plan");
    const checkModule = vi.spyOn(ModuleAccessService, "require").mockRejectedValueOnce(denial);
    await expect(call()).rejects.toBe(denial);
    expect(authorize).toHaveBeenCalledWith(permission);
    expect(checkModule).toHaveBeenCalledWith(module, context);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("lets an authorized unit create a financial account", async () => {
    vi.spyOn(ModuleAccessService, "require").mockImplementationOnce(async () => {
      return {} as Awaited<ReturnType<typeof ModuleAccessService.require>>;
    });
    const rpc = vi.fn(async () => ({ data: { id: itemId }, error: null }));
    createAdminClient.mockReturnValueOnce({ rpc });
    await expect(FinanceService.createAccount({ name: "Conta teste", accountType: "bank" })).resolves.toEqual({ id: itemId });
    expect(rpc).toHaveBeenCalledWith("financial_create_account_internal", expect.objectContaining({ p_store_id: context.storeId }));
  });
});
