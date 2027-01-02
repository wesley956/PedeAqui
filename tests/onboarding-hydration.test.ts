import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ModularOnboardingForm } from "@/features/onboarding/modular-onboarding-form";

vi.mock("@/features/onboarding/actions", () => ({ bootstrapOrganizationAction: vi.fn() }));

describe("commercial onboarding before hydration", () => {
  it("presents the company field with a loading status and defers input until React is ready", () => {
    const markup = renderToStaticMarkup(createElement(ModularOnboardingForm, {
      plans: [{ key: "essential", name: "Essencial", monthlyPriceCents: 3990 }],
      initialPlanKey: "essential",
      trialDays: 7,
    }));

    const companyField = markup.match(/<input\b[^>]*id="onboarding-company-name"[^>]*>/)?.[0];
    expect(companyField).toContain('disabled=""');
    expect(markup).toContain('role="status">Carregando formulário…');
    expect(markup).toMatch(/<button\b[^>]*disabled=""[^>]*>Continuar<\/button>/);
  });
});
