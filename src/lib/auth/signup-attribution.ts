const campaignKeys = ["utm_source", "utm_medium", "utm_campaign"] as const;
type CampaignKey = typeof campaignKeys[number];
export type SignupAttribution = Partial<Record<CampaignKey, string>>;
export type SignupAttributionQuery = Partial<Record<CampaignKey, string | string[]>>;

export function readSignupAttribution(input: Partial<Record<CampaignKey, unknown>> | FormData): SignupAttribution {
  const result: SignupAttribution = {};
  for (const key of campaignKeys) {
    const value = input instanceof FormData ? input.get(key) : input[key];
    if (typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)) {
      result[key] = key === "utm_campaign" ? value : value.toLowerCase();
    }
  }
  return result.utm_source ? result : {};
}

export function withSignupAttribution(path: string, attribution: SignupAttribution) {
  if (!attribution.utm_source) return path;
  const [pathname, query] = path.split("?", 2);
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(attribution)) params.set(key, value);
  return `${pathname}?${params}`;
}
