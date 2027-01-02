import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { BUSINESS_TYPES, MODULE_CATALOG, MODULE_KEYS, type ModuleKey } from "@/modules/module-catalog";

export const PUBLIC_PLAN_KEYS = ["essential", "professional", "management"] as const;
export type PublicPlanKey = (typeof PUBLIC_PLAN_KEYS)[number];

export type CommercialPlan = {
  id: string;
  key: PublicPlanKey;
  name: string;
  description: string;
  monthlyPriceCents: number;
  currency: string;
  featured: boolean;
  features: string[];
};

export type CommercialModule = {
  key: string;
  featureKey: string;
  name: string;
  description: string;
  monthlyPriceCents: number;
};

const FALLBACK_TRIAL_DAYS = 15;

const highlightOrder: Record<PublicPlanKey, readonly ModuleKey[]> = {
  essential: ["catalog", "orders", "customers", "dashboard", "settings"],
  professional: ["catalog", "orders", "deliveries", "production", "conversations", "driver"],
  management: ["pdv", "cash", "finance", "inventory", "purchases", "team"],
};

type FeatureRelation = { key: string; name: string; active: boolean };

function displayedModules(planKey: PublicPlanKey, features: readonly FeatureRelation[]) {
  const names = new Map(features.filter((feature) => feature.active).map((feature) => [feature.key, feature.name]));
  const preferred = highlightOrder[planKey];
  const modules = [...preferred, ...MODULE_KEYS.filter((key) => !preferred.includes(key))];
  return modules.flatMap((key) => {
    const name = names.get(`module.${key}`);
    if (!name) return [];
    const businessTypes = MODULE_CATALOG[key].supportedBusinessTypes;
    if (businessTypes.length === BUSINESS_TYPES.length) return [name];
    const businessNames = { restaurant: "restaurantes", gas: "revendas de gás", generic_commerce: "comércios em geral" };
    return [`${name} (${businessTypes.map((type) => businessNames[type]).join(", ")})`];
  });
}

function isPublicPlanKey(value: string): value is PublicPlanKey {
  return (PUBLIC_PLAN_KEYS as readonly string[]).includes(value);
}

export function formatCommercialPrice(cents: number, currency = "BRL") {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(cents / 100);
}

export class CommercialCatalogService {
  static async listPublicPlans(): Promise<CommercialPlan[]> {
    const admin = createAdminClient();
    const { data: plans, error } = await admin
      .from("plans")
      .select("id,key,name,description,monthly_price_cents,currency,position,current_version_id")
      .eq("active", true)
      .in("key", [...PUBLIC_PLAN_KEYS])
      .order("position", { ascending: true });

    if (error) throw new Error(`commercial_catalog_plans:${error.message}`);

    const versionIds = (plans ?? []).flatMap((plan) => plan.current_version_id ? [plan.current_version_id as string] : []);
    const unversionedIds = (plans ?? []).filter((plan) => !plan.current_version_id).map((plan) => plan.id);
    const [published, legacy] = await Promise.all([
      versionIds.length
        ? admin.from("plan_version_features").select("plan_version_id,features(key,name,active)")
          .in("plan_version_id", versionIds).eq("enabled", true)
        : { data: [], error: null },
      unversionedIds.length
        ? admin.from("plan_features").select("plan_id,features(key,name,active)")
          .in("plan_id", unversionedIds).eq("enabled", true)
        : { data: [], error: null },
    ]);

    if (published.error || legacy.error) {
      throw new Error(`commercial_catalog_features:${published.error?.message ?? legacy.error?.message}`);
    }

    const featuresBySource = new Map<string, FeatureRelation[]>();
    const rows = [
      ...(published.data ?? []).map((row) => ({ source: row.plan_version_id, features: row.features })),
      ...(legacy.data ?? []).map((row) => ({ source: row.plan_id, features: row.features })),
    ];
    for (const row of rows) {
      const relation = row.features as unknown as FeatureRelation | FeatureRelation[] | null;
      const feature = Array.isArray(relation) ? relation[0] : relation;
      if (!feature) continue;
      const current = featuresBySource.get(row.source) ?? [];
      current.push(feature);
      featuresBySource.set(row.source, current);
    }

    return (plans ?? [])
      .filter((plan): plan is typeof plan & { key: PublicPlanKey } => isPublicPlanKey(plan.key))
      .map((plan) => ({
        id: plan.id,
        key: plan.key,
        name: plan.name,
        description: plan.description ?? "",
        monthlyPriceCents: plan.monthly_price_cents,
        currency: plan.currency ?? "BRL",
        featured: plan.key === "professional",
        features: displayedModules(plan.key, featuresBySource.get(plan.current_version_id || plan.id) ?? []),
      }));
  }

  static async getPublicPlan(key: string | null | undefined) {
    if (!key || !isPublicPlanKey(key)) return null;
    const plans = await this.listPublicPlans();
    return plans.find((plan) => plan.key === key) ?? null;
  }

  static async getTrialDays() {
    const admin = createAdminClient();
    const { data } = await admin
      .from("platform_settings")
      .select("value")
      .eq("key", "commercial_trial_days")
      .eq("active", true)
      .maybeSingle();

    const value = data?.value;
    const parsed = typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : value && typeof value === "object" && "days" in value
          ? Number((value as { days?: unknown }).days)
          : Number.NaN;

    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : FALLBACK_TRIAL_DAYS;
  }

  static async listCommercialModules(): Promise<CommercialModule[]> {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("features")
      .select("key,name,description,metadata")
      .eq("active", true)
      .order("name", { ascending: true });

    if (error) throw new Error(`commercial_catalog_modules:${error.message}`);

    return (data ?? []).flatMap((feature) => {
      const metadata = (feature.metadata ?? {}) as Record<string, unknown>;
      if (metadata.commercial_sellable !== true) return [];
      const monthlyPriceCents = Number(metadata.commercial_price_cents);
      const moduleKey = typeof metadata.module_key === "string" ? metadata.module_key.trim() : "";
      if (!moduleKey || !Number.isFinite(monthlyPriceCents) || monthlyPriceCents <= 0) return [];
      return [{
        key: moduleKey,
        featureKey: feature.key,
        name: feature.name,
        description: feature.description ?? "",
        monthlyPriceCents,
      }];
    });
  }
}
