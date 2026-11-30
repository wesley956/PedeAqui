import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const PROTECTED_PREFIXES = [
  "/dashboard", "/pedidos", "/pdv", "/producao", "/cardapio", "/clientes", "/equipe", "/configuracoes",
  "/caixa", "/conversas", "/crescimento", "/entregador", "/entregas", "/escala", "/estoque", "/financeiro",
  "/fiscal", "/fornecedores", "/compras", "/salao", "/onboarding", "/assinatura", "/acesso-negado", "/recurso-indisponivel",
];

function getSafeReturnPath(value: string | null) {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/dashboard";
  return value;
}

export async function updateSession(request: NextRequest, forwardedHeaders = new Headers(request.headers)) {
  const nextResponse = () => NextResponse.next({ request: { headers: forwardedHeaders } });
  let response = nextResponse();
  const redirectWithCookies = (destination: URL) => {
    const redirect = NextResponse.redirect(destination);
    response.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie));
    return redirect;
  };
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const pathname = request.nextUrl.pathname;
  const diagnostic = pathname === "/onboarding" &&
    process.env.GITHUB_ACTIONS === "true" &&
    url === "http://127.0.0.1:54321";
  const isProtected = PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

  if (!url || !publishableKey) {
    if (isProtected) {
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.search = "";
      loginUrl.searchParams.set("error", "auth_unavailable");
      loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
      return redirectWithCookies(loginUrl);
    }
    return response;
  }

  try {
    const supabase = createServerClient(url, publishableKey, {
      cookies: {
        getAll() { return request.cookies.getAll(); },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          // Server Components must receive the refreshed session as well.
          forwardedHeaders.set("cookie", request.headers.get("cookie") ?? "");
          const previousCookies = response.cookies.getAll();
          response = nextResponse();
          previousCookies.forEach((cookie) => response.cookies.set(cookie));
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });

    const { data, error } = await supabase.auth.getClaims();
    const isAuthenticated = Boolean(data?.claims?.sub);
    if (diagnostic) {
      console.log("ONBOARDING_AUTH_FIXTURE", JSON.stringify({
        sessionCookieCount: request.cookies.getAll().filter(cookie => /-auth-token(?:\.\d+)?$/.test(cookie.name)).length,
        hasClaims: isAuthenticated,
        authError: error?.code ?? error?.name ?? null,
      }));
    }
    if (!isAuthenticated && isProtected) {
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.search = "";
      loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
      return redirectWithCookies(loginUrl);
    }
    if (isAuthenticated && pathname === "/login") {
      const returnPath = getSafeReturnPath(request.nextUrl.searchParams.get("next"));
      return redirectWithCookies(new URL(returnPath, request.url));
    }
    return response;
  } catch (error) {
    if (diagnostic) {
      console.log("ONBOARDING_AUTH_FIXTURE_EXCEPTION", error instanceof Error ? error.name : "unknown");
    }
    if (isProtected) {
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.search = "";
      loginUrl.searchParams.set("error", "auth_unavailable");
      loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
      return redirectWithCookies(loginUrl);
    }
    return response;
  }
}
