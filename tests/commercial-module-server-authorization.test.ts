import { afterEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@/server/access/permissions";
import { RoleService } from "@/server/access/role-service";
import { CashService } from "@/server/cash/cash-service";
import { ConversationClaimService } from "@/server/conversations/conversation-claim-service";
import { ConversationMediaService } from "@/server/conversations/conversation-media-service";
import { ConversationService } from "@/server/conversations/conversation-service";
import { ConversationSettingsService } from "@/server/conversations/settings-service";
import { DeliveryOperationsService } from "@/server/delivery/delivery-operations-service";
import { DriverHistoryPolicyService } from "@/server/delivery/driver-history-policy-service";
import { DriverMobileAccessService } from "@/server/delivery/driver-mobile-access-service";
import { RouteTrackingService } from "@/server/delivery/route-tracking-service";
import { DiningService } from "@/server/dining/dining-service";
import { FinanceReadService } from "@/server/finance/finance-read-service";
import { FinanceService } from "@/server/finance/finance-service";
import { InventoryService } from "@/server/inventory/inventory-service";
import { RecipeService } from "@/server/inventory/recipe-service";
import { ModuleAccessService, ModuleUnavailableError } from "@/server/modules/module-access-service";
import { DomainVerificationService } from "@/server/platform/domain-verification-service";
import { EntitlementError } from "@/server/platform/entitlement-service";
import { ScaleService } from "@/server/platform/scale-service";
import { PurchaseService } from "@/server/purchases/purchase-service";
import { SupplierService } from "@/server/purchases/supplier-service";
import { InvitationService } from "@/server/team/invitation-service";
import { TeamManagementService } from "@/server/team/team-management-service";

const { authorize, authorizeOrganization, createAdminClient, context } = vi.hoisted(() => {
  const context = { organizationId: "organization", storeId: "store", userId: "owner" };
  return {
    context, authorize: vi.fn(async () => context),
    authorizeOrganization: vi.fn(async () => ({ ...context, storeId: null })),
    createAdminClient: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/server/access/authorize", () => ({ authorize, authorizeOrganization, AuthorizationError: Error }));
vi.mock("@/server/access/context", () => ({ getAccessContext: async () => context }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("commercial module server authorization", () => {
  const itemId = "00000000-0000-4000-8000-000000000001";
  const operations = [
    { module: "conversations", permission: PERMISSIONS.CONVERSATIONS_VIEW, call: () => ConversationService.loadConversationMessages(itemId) },
    { module: "conversations", permission: PERMISSIONS.CONVERSATIONS_VIEW, call: () => ConversationMediaService.signedUrl(itemId, itemId, false) },
    { module: "conversations", permission: PERMISSIONS.CONVERSATIONS_MANAGE, call: () => ConversationClaimService.assume(itemId) },
    { module: "conversations", permission: PERMISSIONS.CONVERSATIONS_REPLY, call: () => ConversationService.sendAgentText({ conversationId: itemId, body: "Teste de homologação" }) },
    { module: "conversations", permission: PERMISSIONS.INTEGRATIONS_MANAGE, call: () => ConversationSettingsService.load() },
    { module: "deliveries", permission: PERMISSIONS.DELIVERY_ASSIGN, call: () => DeliveryOperationsService.loadOperations() },
    { module: "deliveries", permission: PERMISSIONS.DELIVERY_ASSIGN, call: () => DeliveryOperationsService.markWaiting(itemId) },
    { module: "deliveries", permission: PERMISSIONS.DELIVERY_ASSIGN, call: () => DeliveryOperationsService.assign(itemId, itemId, null) },
    { module: "driver", permission: PERMISSIONS.DELIVERY_VIEW, call: () => DeliveryOperationsService.loadDriverView() },
    { module: "driver", permission: PERMISSIONS.DELIVERY_MANAGE, call: () => DriverHistoryPolicyService.set(true) },
    { module: "driver", permission: PERMISSIONS.DELIVERY_UPDATE, call: () => DeliveryOperationsService.selfClaim(itemId) },
    { module: "driver", permission: PERMISSIONS.DELIVERY_MANAGE, call: () => DriverMobileAccessService.createInvitation({ driverId: itemId }) },
    { module: "driver", permission: PERMISSIONS.DELIVERY_UPDATE, call: () => RouteTrackingService.startForDelivery(itemId) },
    { module: "purchases", permission: PERMISSIONS.PURCHASES_VIEW, call: () => PurchaseService.load() },
    { module: "purchases", permission: PERMISSIONS.PURCHASES_MANAGE, call: () => PurchaseService.send(itemId) },
    { module: "suppliers", permission: PERMISSIONS.SUPPLIERS_VIEW, call: () => SupplierService.load() },
    { module: "suppliers", permission: PERMISSIONS.SUPPLIERS_MANAGE, call: () => SupplierService.create({ name: "Fornecedor teste", leadTimeDays: 1, minimumOrder: "0" }) },
    { module: "cash", permission: PERMISSIONS.CASH_VIEW, call: () => CashService.loadDashboard() },
    { module: "cash", permission: PERMISSIONS.CASH_MANAGE, call: () => CashService.createRegister({ code: "TESTE", name: "Caixa teste" }) },
    { module: "dining", permission: PERMISSIONS.DINING_VIEW, call: () => DiningService.listTables() },
    { module: "dining", permission: PERMISSIONS.DINING_MANAGE, call: () => DiningService.createTable({ code: "TESTE", name: "Mesa teste", capacity: 2, qrEnabled: false }) },
    { module: "finance", permission: "finance.view", call: () => FinanceReadService.load({ from: null, to: null }) },
    { module: "finance", permission: "finance.manage", call: () => FinanceService.createAccount({ name: "Conta teste", accountType: "bank" }) },
    { module: "inventory", permission: PERMISSIONS.INVENTORY_VIEW, call: () => InventoryService.load() },
    { module: "inventory", permission: PERMISSIONS.INVENTORY_ADJUST, call: () => InventoryService.reconcile({ inventoryItemId: itemId, countedQuantity: "1", reason: "Conferência" }) },
    { module: "inventory", permission: PERMISSIONS.RECIPES_MANAGE, call: () => RecipeService.createVersion({ targetType: "product", targetId: itemId, items: [{ inventoryItemId: itemId, quantity: "1" }] }) },
    { module: "scale", permission: PERMISSIONS.SCALE_VIEW, call: () => ScaleService.load() },
    { module: "scale", permission: PERMISSIONS.BRANDING_MANAGE, call: () => ScaleService.configureBranding({ whiteLabelEnabled: false, hidePedeAquiBranding: false }) },
    { module: "scale", permission: PERMISSIONS.BRANDING_MANAGE, call: () => ScaleService.configureDomain({ hostname: "example.com" }) },
    { module: "scale", permission: PERMISSIONS.BRANDING_MANAGE, call: () => DomainVerificationService.verify(itemId) },
    { module: "scale", permission: PERMISSIONS.SCALE_MANAGE, call: () => ScaleService.createGroup({ key: "teste", name: "Grupo teste" }) },
    { module: "scale", permission: PERMISSIONS.SCALE_MANAGE, call: () => ScaleService.assignStore({ groupId: itemId, storeId: itemId }) },
    { module: "scale", permission: PERMISSIONS.INTEGRATIONS_MANAGE, call: () => ScaleService.installIntegration({ adapterKey: "teste", environment: "sandbox" }) },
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

  it("does not read courier history settings when the driver module is unavailable", async () => {
    const denial = new ModuleUnavailableError("driver", "not_in_plan");
    vi.spyOn(ModuleAccessService, "require").mockRejectedValueOnce(denial);
    await expect(DriverHistoryPolicyService.get()).resolves.toBeNull();
    expect(authorize).toHaveBeenCalledWith(PERMISSIONS.DELIVERY_VIEW);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("keeps creating a group subject to the multiunit feature after the scale module is available", async () => {
    vi.spyOn(ModuleAccessService, "require").mockResolvedValue({} as Awaited<ReturnType<typeof ModuleAccessService.require>>);
    const rpc = vi.fn().mockResolvedValueOnce({ data: { enabled: false }, error: null });
    createAdminClient.mockReturnValueOnce({ rpc });
    await expect(ScaleService.createGroup({ key: "teste", name: "Grupo teste" })).rejects.toBeInstanceOf(EntitlementError);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("organization_entitlement_internal", expect.objectContaining({
      p_organization_id: context.organizationId,
      p_feature_key: "scale.multiunit",
    }));
  });

  it("checks team availability in the active store and preserves organization permission scope", async () => {
    const denial = new ModuleUnavailableError("team", "not_in_plan");
    const checkModule = vi.spyOn(ModuleAccessService, "require").mockRejectedValue(denial);
    await expect(TeamManagementService.load()).rejects.toBe(denial);
    await expect(TeamManagementService.suspendMember(itemId)).rejects.toBe(denial);
    await expect(TeamManagementService.cancelInvitation(itemId)).rejects.toBe(denial);
    await expect(InvitationService.create({ email: "team@example.com", roleId: itemId, storeIds: [itemId] })).rejects.toBe(denial);
    await expect(RoleService.createCustom({ key: "operador-teste", name: "Operador", permissions: ["orders.view"] })).rejects.toBe(denial);
    expect(authorizeOrganization).toHaveBeenCalledWith(PERMISSIONS.TEAM_VIEW, context);
    expect(authorizeOrganization).toHaveBeenCalledWith(PERMISSIONS.TEAM_MANAGE, context);
    expect(checkModule).toHaveBeenCalledWith("team", context);
    expect(createAdminClient).not.toHaveBeenCalled();
  });
});
