import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import {
  MODULE_CATALOG,
  isBusinessType,
  isModulePreset,
  modulesForPreset,
  type ModuleKey,
} from "@/modules/module-catalog";

export class StoreModuleStateService {
  static async isEnabledForPublicUse(organizationId: string, storeId: string, moduleKey: ModuleKey) {
    if (!await this.isEnabled(organizationId, storeId, moduleKey)) return false;

    const admin = createAdminClient();
    const { data: subscriptions, error: subscriptionError } = await admin
      .from("organization_subscriptions").select("id").eq("organization_id", organizationId).limit(1);
    if (subscriptionError) throw subscriptionError;
    // Keep existing public surfaces available for legacy organizations without a commercial contract.
    if (!subscriptions?.length) return true;

    const { data, error } = await admin.rpc("organization_entitlement_internal", {
      p_organization_id: organizationId,
      p_feature_key: MODULE_CATALOG[moduleKey].entitlementFeatureKey ?? `module.${moduleKey}`,
      p_at: new Date().toISOString(),
    });
    if (error) throw error;
    return (data as { enabled?: boolean } | null)?.enabled === true;
  }

  static async isEnabled(organizationId: string, storeId: string, moduleKey: ModuleKey) {
    const admin = createAdminClient();
    const [storeResult, moduleResult] = await Promise.all([
      admin
        .from("stores")
        .select("business_type,module_preset")
        .eq("organization_id", organizationId)
        .eq("id", storeId)
        .maybeSingle(),
      admin
        .from("store_modules")
        .select("enabled")
        .eq("organization_id", organizationId)
        .eq("store_id", storeId)
        .eq("module_key", moduleKey)
        .maybeSingle(),
    ]);

    if (storeResult.error) throw storeResult.error;
    if (moduleResult.error) throw moduleResult.error;
    if (!storeResult.data) return false;
    if (moduleResult.data) return moduleResult.data.enabled === true;

    const rawBusinessType = String(storeResult.data.business_type ?? "restaurant");
    const businessType = isBusinessType(rawBusinessType) ? rawBusinessType : "restaurant";
    if (businessType === "restaurant") return true;

    const rawPreset = String(storeResult.data.module_preset ?? "complete");
    const preset = isModulePreset(rawPreset) ? rawPreset : "complete";
    return modulesForPreset(businessType, preset).includes(moduleKey);
  }
}
