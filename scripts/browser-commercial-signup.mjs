import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { chromium, devices } from "playwright";

const app = "http://127.0.0.1:3000";
const supabase = "http://127.0.0.1:54321";
const mailpit = "http://127.0.0.1:54324";
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(new URL(process.env.BASE_URL).origin, app);
assert.equal(new URL(process.env.APP_URL).origin, app);
assert.equal(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin, supabase);
assert.ok(process.env.SUPABASE_SERVICE_ROLE_KEY);

const admin = createClient(supabase, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const unique = randomUUID().slice(0, 8);
const email = `commercial-${unique}@example.com`;
const shopName = `Loja Comercial ${unique}`;
const productName = "Lanche de homologação";
const checks = {};

async function read(query) {
  const { data, error } = await query;
  if (error) throw new Error(`Fixture database: ${error.code ?? "unknown"} ${error.message}`);
  return data;
}

async function findSignupEmail() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(`${mailpit}/api/v1/messages`);
    assert.ok(response.ok, "Disposable mailbox is reachable");
    const { messages } = await response.json();
    const message = messages?.find(item => item.To?.some(address => address.Address === email));
    if (message) {
      const detail = await fetch(`${mailpit}/api/v1/message/${encodeURIComponent(message.ID)}`);
      assert.ok(detail.ok, "Signup email payload is available");
      return (await detail.json()).HTML;
    }
    await delay(1000);
  }
  throw new Error("Signup email did not arrive in the disposable mailbox");
}

async function preparePickup(store) {
  const scope = { organization_id: store.organization_id, store_id: store.id };
  await read(admin.from("store_menu_settings").upsert({
    ...scope, allow_pickup: true, allow_delivery: false, active: true, accepting_orders: true, paused_at: null,
  }, { onConflict: "store_id" }));
  const hours = Array.from({ length: 7 }, (_, weekday) => [
    { ...scope, weekday, opens_at: "00:00", closes_at: "12:00", closes_next_day: false },
    { ...scope, weekday, opens_at: "12:00", closes_at: "00:00", closes_next_day: true },
  ]).flat();
  await read(admin.from("store_hours").upsert(hours, {
    onConflict: "store_id,weekday,opens_at,closes_at,closes_next_day",
  }));
  await read(admin.from("store_payment_methods").upsert({
    ...scope, method: "cash", enabled: true,
  }, { onConflict: "store_id,method" }));
}

function allowFixtureRequest(route) {
  const { origin } = new URL(route.request().url());
  return [app, supabase].includes(origin) ? route.continue() : route.abort();
}

async function pageFor(browser) {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block" });
  await context.route("**/*", allowFixtureRequest);
  return context.newPage();
}

const browser = await chromium.launch();
try {
  const owner = await pageFor(browser);
  await owner.goto(`${app}/?utm_source=instagram&utm_medium=paid_social&utm_campaign=homologacao`);
  await owner.getByRole("link", { name: "Criar minha conta", exact: true }).first().click();
  const plan = owner.locator('a[href^="/cadastro?plan="]').first();
  const planKey = new URL(await plan.getAttribute("href"), app).searchParams.get("plan");
  assert.ok(planKey);
  await plan.click();
  await owner.locator('input[name="email"]').fill(email);
  await owner.locator('input[name="password"]').fill(`PedeAqui!${unique}Q7`);
  await owner.getByRole("button", { name: "Começar teste grátis" }).click();
  await owner.waitForURL(url => url.pathname === "/login" && url.searchParams.get("status") === "check_email");
  checks.registrationSubmitted = true;

  const html = await findSignupEmail();
  const link = await owner.evaluate(emailHtml => {
    const document = new DOMParser().parseFromString(emailHtml, "text/html");
    return [...document.querySelectorAll("a[href]")].map(item => item.href).find(href => href.includes("/auth/v1/verify"));
  }, html);
  assert.ok(link, "Signup email contains a verification link");
  const verificationUrl = new URL(link);
  assert.equal(verificationUrl.origin, supabase);
  const callbackUrl = new URL(verificationUrl.searchParams.get("redirect_to"));
  assert.equal(callbackUrl.origin, app);
  assert.equal(callbackUrl.pathname, "/auth/callback");
  const authRedirects = [];
  const sessionHeaderChecks = [];
  const onboardingHeaderChecks = [];
  const traceRedirect = response => {
    if (!response.request().isNavigationRequest()) return;
    const url = new URL(response.url());
    authRedirects.push({
      path: url.pathname,
      status: response.status(),
      hasCode: url.searchParams.has("code"),
      callbackError: url.searchParams.get("error") === "auth_callback",
      hasPlan: url.searchParams.has("plan"),
      hasReturnPath: url.searchParams.has("next"),
    });
    if (url.pathname === "/auth/callback") {
      sessionHeaderChecks.push(response.headerValues("set-cookie").then(values =>
        values.filter(value => /^sb-[^=]+-auth-token(?:\.\d+)?=/.test(value)).length));
    }
    if (url.pathname === "/onboarding") {
      onboardingHeaderChecks.push(response.request().allHeaders().then(headers =>
        (headers.cookie ?? "").split(";").some(value => /-auth-token(?:\.\d+)?=/.test(value))));
    }
  };
  const verifierCount = (await owner.context().cookies()).filter(cookie => cookie.name.endsWith("-code-verifier")).length;
  owner.on("response", traceRedirect);
  try {
    await owner.context().unroute("**/*", allowFixtureRequest);
    await owner.goto(link, { waitUntil: "domcontentloaded" });
    await owner.waitForURL(url => url.pathname === "/onboarding" && url.searchParams.get("plan") === planKey, {
      waitUntil: "domcontentloaded", timeout: 10_000,
    });
    checks.authRedirectSucceeded = true;
  } catch {
    const browserCookies = await owner.context().cookies();
    const probe = createServerClient(supabase, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
      cookies: { getAll: () => browserCookies, setAll: () => {} },
    });
    const claims = await probe.auth.getClaims();
    const user = await probe.auth.getUser();
    checks.authRedirectSucceeded = false;
    console.log("COMMERCIAL_AUTH_REDIRECT", JSON.stringify({
      verifierCount, finalPath: new URL(owner.url()).pathname, redirects: authRedirects,
      sessionHeaders: await Promise.all(sessionHeaderChecks),
      sentCookieToOnboarding: await Promise.all(onboardingHeaderChecks),
      browserSessionCookies: browserCookies.filter(cookie => /-auth-token(?:\.\d+)?$/.test(cookie.name)).length,
      claimsError: claims.error?.code ?? claims.error?.name ?? null,
      userError: user.error?.code ?? user.error?.name ?? null,
    }));
    assert.ok(claims.data?.claims?.sub && user.data?.user?.email_confirmed_at, "E-mail verification must establish a valid session");
  } finally {
    owner.off("response", traceRedirect);
    await owner.context().route("**/*", allowFixtureRequest);
  }
  checks.emailConfirmed = true;
  if (!checks.authRedirectSucceeded) {
    // Check downstream behavior separately while still failing the primary redirect gate.
    await owner.goto(`${app}/onboarding?plan=${encodeURIComponent(planKey)}`, { waitUntil: "domcontentloaded" });
  }

  await owner.getByLabel("Nome da empresa").fill(`Empresa Comercial ${unique}`);
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByLabel("Nome da unidade").fill(shopName);
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Qual é o seu tipo de negócio?" }).waitFor();
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Confirme seu plano" }).waitFor();
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Confira antes de criar" }).waitFor();
  await owner.getByRole("button", { name: "Criar e começar teste" }).click();
  await owner.waitForURL(url => url.pathname === "/dashboard");

  const store = await read(admin.from("stores").select("id,organization_id,slug").eq("name", shopName).single());
  const subscription = await read(admin.from("organization_subscriptions")
    .select("status,trial_ends_at").eq("organization_id", store.organization_id).single());
  assert.equal(subscription.status, "trialing");
  assert.ok(Date.parse(subscription.trial_ends_at) > Date.now());
  checks.storeAndTrialCreated = true;

  await owner.goto(`${app}/cardapio/produtos/novo`);
  await owner.locator('input[name="name"]').fill(productName);
  await owner.locator('input[name="price"]').fill("25,00");
  await owner.getByRole("button", { name: "Salvar produto" }).click();
  await owner.getByRole("status").filter({ hasText: /produto.*(criado|salvo|cadastro)/i }).waitFor();
  await preparePickup(store);

  const customer = await pageFor(browser);
  await customer.goto(`${app}/m/${store.slug}`);
  await customer.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
  await customer.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
  await customer.waitForURL(`**/m/${store.slug}/checkout`);
  checks.productPublished = true;

  await customer.locator('input[name="phone"]').fill("11999999999");
  await customer.locator('input[name="name"]').fill("Cliente Homologação");
  await customer.locator('input[name="paymentMethod"][value="cash"]').check();
  await customer.getByRole("button", { name: /Calcular total e revisar/ }).click();
  await customer.waitForURL(url => url.searchParams.get("erro") === "total_updated");
  await customer.getByRole("button", { name: /Confirmar pedido/ }).click();
  await customer.waitForURL(`**/m/${store.slug}/pedido/**`);
  const orders = await read(admin.from("orders").select("display_number,fulfillment_type,payment_method_snapshot,total_cents")
    .eq("organization_id", store.organization_id).eq("store_id", store.id));
  assert.equal(orders.length, 1);
  assert.ok(Number(orders[0].display_number) > 0);
  assert.equal(orders[0].fulfillment_type, "pickup");
  assert.equal(orders[0].payment_method_snapshot, "cash");
  assert.equal(Number(orders[0].total_cents), 2500);
  checks.firstPickupOrderPersisted = true;
  assert.equal(checks.authRedirectSucceeded, true, "E-mail verification must return directly to onboarding");
  console.log("COMMERCIAL_SIGNUP_OK", JSON.stringify(checks));
} finally {
  await browser.close();
  await mkdir("artifacts/browser-homologation", { recursive: true });
  await writeFile("artifacts/browser-homologation/commercial-signup.json", JSON.stringify(checks, null, 2) + "\n");
}
