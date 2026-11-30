import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/auth/callback/route";

const mocks = vi.hoisted(() => ({
  createServerClient: vi.fn(),
  exchange: vi.fn(),
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));

describe("auth callback redirect cookies", () => {
  it("uses the incoming verifier and writes session cookies on the onboarding redirect", async () => {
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
    expect(response.headers.get("location")).toBe("https://example.com/onboarding?plan=essential");
    expect(response.cookies.get("sb-example-auth-token.0")?.value).toBe("fixture-session");
  });

  it("keeps failed exchanges on the login error route", async () => {
    mocks.createServerClient.mockReturnValue({
      auth: { exchangeCodeForSession: async () => ({ error: new Error("failed") }) },
    });
    const response = await GET(new NextRequest("https://example.com/auth/callback?code=invalid"));
    expect(response.headers.get("location")).toBe("https://example.com/login?error=auth_callback");
    expect(response.cookies.getAll()).toEqual([]);
  });
});
