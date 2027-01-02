import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { safeInternalPath } from "@/lib/auth/safe-return-path";

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const next = safeInternalPath(url.searchParams.get("next"), "/dashboard") ?? "/dashboard";

  if (code) {
    const destination = new URL(next, url.origin);
    const response = destination.pathname === "/onboarding"
      ? onboardingResponse(destination)
      : relativeRedirect(next);
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      {
        cookies: {
          getAll: () => request.cookies.getAll(),
          setAll: (cookies) => {
            for (const { name, value, options } of cookies) {
              response.cookies.set(name, value, options);
            }
          },
        },
      },
    );
    const flowId = url.searchParams.get("sb_flow_id");
    const { error } = await supabase.auth.exchangeCodeForSession(code, flowId ? { flowId } : undefined);
    if (!error) return response;
  }

  return relativeRedirect("/login?error=auth_callback");
}

function relativeRedirect(destination: string) {
  return new NextResponse(null, { status: 307, headers: { location: destination } });
}

function onboardingResponse(destination: URL) {
  // Finish receiving the session cookies before the browser starts loading onboarding.
  const href = (destination.pathname + destination.search + destination.hash)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return new NextResponse(
    `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Configurar o PedeAqui</title><meta http-equiv="refresh" content="0;url=${href}"><a href="${href}">Continuar para a configuração</a></html>`,
    { headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    } },
  );
}
