import { afterEach, describe, expect, it, vi } from "vitest";
import { requestPasswordResetAction, signUpAction } from "@/features/auth/actions";
import { readSignupAttribution, withSignupAttribution } from "@/lib/auth/signup-attribution";

const { signUp, resetPasswordForEmail, headers } = vi.hoisted(() => ({
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  headers: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers }));
vi.mock("next/navigation", () => ({
  redirect: (destination: string) => { throw new Error(destination); },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { signUp, resetPasswordForEmail } }),
}));

afterEach(() => vi.unstubAllEnvs());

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

  it("passes the sanitized campaign to Auth and preserves it on a signup error", async () => {
    signUp.mockResolvedValueOnce({ data: { user: null, session: null }, error: { message: "unavailable" } });
    const form = new FormData();
    form.set("email", "owner@example.com");
    form.set("password", "fixture-password");
    form.set("plan", "essential");
    form.set("utm_source", "instagram");
    form.set("utm_medium", "paid_social");
    form.set("utm_campaign", "early-pilot");

    await expect(signUpAction(form)).rejects.toThrow(
      /\/cadastro\?error=signup_failed.*utm_source=instagram.*utm_campaign=early-pilot/,
    );
    expect(signUp).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({
        data: {
          selected_plan_key: "essential",
          signup_attribution: { utm_source: "instagram", utm_medium: "paid_social", utm_campaign: "early-pilot" },
        },
      }),
    }));
  });

  it("keeps signup confirmation and password recovery on the configured alternate host", async () => {
    vi.stubEnv("APP_URL", "https://principal.example");
    vi.stubEnv("AUTH_EMAIL_ALTERNATE_ORIGINS", "https://contingencia.example");
    headers.mockResolvedValueOnce(new Headers({ host: "contingencia.example" }));
    headers.mockResolvedValueOnce(new Headers({ host: "contingencia.example" }));
    signUp.mockResolvedValueOnce({ data: { user: null, session: null }, error: null });
    const form = new FormData();
    form.set("email", "owner@example.com");
    form.set("password", "fixture-password");
    form.set("plan", "essential");

    await expect(signUpAction(form)).rejects.toThrow("/login?status=check_email");
    const signupUrl = new URL(signUp.mock.lastCall?.[0].options.emailRedirectTo);
    expect(signupUrl.origin).toBe("https://contingencia.example");
    expect(signupUrl.searchParams.get("next")).toBe("/onboarding?plan=essential");

    await expect(requestPasswordResetAction(form)).rejects.toThrow("/recuperar-senha?status=sent");
    expect(resetPasswordForEmail).toHaveBeenLastCalledWith("owner@example.com", {
      redirectTo: "https://contingencia.example/auth/callback?next=/nova-senha",
    });
  });

  it("uses the canonical origin for a request on a host absent from the configuration", async () => {
    vi.stubEnv("APP_URL", "https://principal.example");
    vi.stubEnv("AUTH_EMAIL_ALTERNATE_ORIGINS", "https://contingencia.example");
    headers.mockResolvedValueOnce(new Headers({ host: "outra-origem.example" }));
    const form = new FormData();
    form.set("email", "owner@example.com");

    await expect(requestPasswordResetAction(form)).rejects.toThrow("/recuperar-senha?status=sent");
    expect(resetPasswordForEmail).toHaveBeenLastCalledWith("owner@example.com", {
      redirectTo: "https://principal.example/auth/callback?next=/nova-senha",
    });
  });
});
