import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/auth/callback/route";

const mocks = vi.hoisted(() => ({
  createServerClient: vi.fn(),
  exchange: vi.fn(),
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));

describe("auth callback redirect cookies", () => {
  it("writes session cookies on the same-origin navigation response for onboarding", async () => {
    const request = new NextRequest("https://example.com/auth/callback?code=example&next=%2Fonboarding%3Fplan%3Dessential&sb_flow_id=fixture-flow", {
      headers: { cookie: "sb-example-auth-token-code-verifier=fixture-verifier" },
    });
    mocks.createServerClient.mockImplementation((_url, _key, options) => ({
      auth: {
        exchangeCodeForSession: async (...args: unknown[]) => {
          mocks.exchange(...args);
          expect(options.cookies.getAll()).toContainEqual({
            name: "sb-example-auth-token-code-verifier", value: "fixture-verifier",
          });
          options.cookies.setAll([
            { name: "sb-example-auth-token.0", value: "fixture-session", options: { path: "/", sameSite: "lax" } },
          ]);
          return { error: null };
        },
      },
    }));

    const response = await GET(request);
    expect(mocks.exchange).toHaveBeenCalledWith("example", { flowId: "fixture-flow" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.cookies.get("sb-example-auth-token.0")?.value).toBe("fixture-session");
    const markup = await response.text();
    expect(markup).toContain('http-equiv="refresh" content="0;url=/onboarding?plan=essential"');
    expect(markup).toContain('href="/onboarding?plan=essential"');
  });

  it("keeps failed exchanges on the login error route", async () => {
    mocks.createServerClient.mockReturnValue({
      auth: { exchangeCodeForSession: async () => ({ error: new Error("failed") }) },
    });
    const response = await GET(new NextRequest("https://0.0.0.0:3000/auth/callback?code=invalid"));
    expect(response.headers.get("location")).toBe("/login?error=auth_callback");
    expect(response.cookies.getAll()).toEqual([]);
  });

  it("keeps valid password recovery on the browser's public origin", async () => {
    mocks.createServerClient.mockReturnValue({
      auth: { exchangeCodeForSession: async () => ({ error: null }) },
    });
    const response = await GET(new NextRequest("https://0.0.0.0:3000/auth/callback?code=fixture&next=%2Fnova-senha"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/nova-senha");
  });
});
