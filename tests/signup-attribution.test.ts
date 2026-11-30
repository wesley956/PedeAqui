import { describe, expect, it } from "vitest";
import { readSignupAttribution, withSignupAttribution } from "@/lib/auth/signup-attribution";

describe("signup campaign attribution", () => {
  it("preserves the campaign and selected plan through signup links", () => {
    const attribution = readSignupAttribution({ utm_source: "Instagram", utm_medium: "Paid_Social", utm_campaign: "novembro-01" });
    const href = withSignupAttribution("/cadastro?plan=essential", attribution);
    expect(Object.fromEntries(new URL(href, "https://example.com").searchParams)).toEqual({
      plan: "essential", utm_source: "instagram", utm_medium: "paid_social", utm_campaign: "novembro-01",
    });
  });

  it("validates submitted campaign data again and rejects free-form identifiers", () => {
    const form = new FormData();
    form.set("utm_source", "ig");
    form.set("utm_medium", "paid_social");
    form.set("utm_campaign", "name@example.com");
    form.set("fbclid", "external-tracking-id");
    expect(readSignupAttribution(form)).toEqual({ utm_source: "ig", utm_medium: "paid_social" });
  });

  it("keeps direct signup URLs unchanged and ignores ambiguous or oversized parameters", () => {
    const missingSource = readSignupAttribution({ utm_source: ["ig", "fb"], utm_campaign: "launch" });
    expect(withSignupAttribution("/cadastro", missingSource)).toBe("/cadastro");
    expect(readSignupAttribution({ utm_source: "instagram", utm_campaign: "a".repeat(65) }))
      .toEqual({ utm_source: "instagram" });
  });
});
