import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import { chromium, devices, webkit } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const useWebKit = process.argv.includes("--webkit");
const fixtureSupabase = "http://127.0.0.1:54321";
const app = useWebKit ? "https://127.0.0.1:3443" : "http://127.0.0.1:3000";
const supabase = useWebKit ? "https://127.0.0.1:54443" : fixtureSupabase;
const mailpit = "http://127.0.0.1:54324";
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(new URL(process.env.BASE_URL).origin, app);
assert.equal(new URL(process.env.APP_URL).origin, app);
assert.equal(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin, supabase);
assert.ok(process.env.SUPABASE_SERVICE_ROLE_KEY);

const admin = createClient(fixtureSupabase, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const unique = randomUUID().slice(0, 8);
const productName = "Lanche de homologação";
const mobileDevice = devices[useWebKit ? "iPhone 14" : "Pixel 7"];
const checks = { browser: useWebKit ? "webkit" : "chromium" };

async function read(query) {
  const { data, error } = await query;
  if (error) throw new Error(`Fixture database: ${error.code ?? "unknown"} ${error.message}`);
  return data;
}

async function findSignupEmail(email) {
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

const isExternalFixtureUrl = url => url.origin !== app && url.origin !== supabase;
const blockExternalFixtureRequest = route => route.abort();

async function pageFor(browser, options = mobileDevice) {
  const context = await browser.newContext({ ...options, serviceWorkers: "block", ignoreHTTPSErrors: useWebKit });
  await context.route(isExternalFixtureUrl, blockExternalFixtureRequest);
  return context.newPage();
}

async function tabTo(page, control) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await control.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail("Checkout control was unreachable after 40 Tab presses");
}

async function verifySoldOutCart(browser, store) {
  const menu = await pageFor(browser);
  const product = await read(admin.from("products").select("id,availability,image_url")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("name", productName).single());
  const updateProduct = values => read(admin.from("products").update(values)
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("id", product.id).select("id").single());
  const missingImage = `${supabase}/storage/v1/object/public/catalog-media/missing-${unique}.webp`;
  await updateProduct({ image_url: missingImage });
  try {
    await openFixturePage(menu, `/m/${store.slug}`);
    await menu.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
    await menu.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).waitFor();
    const shopper = await menu.context().newPage();
    await menu.close();
    await openFixturePage(shopper, `/m/${store.slug}/carrinho`);
    const line = shopper.locator("article").filter({ hasText: productName });
    const snapshots = await read(admin.from("cart_items").select("product_image_url_snapshot")
      .eq("store_id", store.id).eq("product_id", product.id));
    assert.deepEqual(snapshots, [{ product_image_url_snapshot: missingImage }]);
    try {
      await line.waitFor();
    } catch (error) {
      console.log("CART_FIXTURE_STATE", JSON.stringify({
        path: new URL(shopper.url()).pathname,
        headings: await shopper.getByRole("heading").allTextContents(),
      }));
      throw error;
    }
    await line.getByText("Sem foto", { exact: true }).waitFor();
    checks.cartUsesFallbackForUnavailableImage = true;
    await updateProduct({ availability: "sold_out" });
    await shopper.reload();
    const itemStates = await read(admin.from("cart_items").select("validation_status")
      .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("product_id", product.id));
    const observed = await shopper.locator("main").innerText();
    assert.ok(await line.getByText("INDISPONÍVEL", { exact: true }).count(),
      `Sold-out cart: ${JSON.stringify({ itemStates, view: observed.slice(0, 950) })}`);
    await shopper.getByText("Corrija o carrinho para continuar", { exact: true }).waitFor();
    assert.equal(await shopper.getByRole("link", { name: /Continuar →/ }).count(), 0);
    const total = shopper.locator('[aria-label="Continuar pedido"] strong');
    assert.match(await total.innerText(), /R\$\s*0,00/);
    await line.getByRole("button", { name: "Remover" }).click();
    await shopper.getByRole("heading", { name: "Seu carrinho está vazio" }).waitFor();
    checks.soldOutItemExcludedAndRemoved = true;
  } finally {
    await updateProduct({ availability: product.availability, image_url: product.image_url });
    await menu.context().close();
  }
}

async function openFixturePage(page, pathname) {
  const target = `${app}${pathname}`;
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    const previousUrl = page.url();
    try {
      response = await page.goto(target, { waitUntil: "domcontentloaded" });
    } catch (error) {
      // After a server action, WebKit may finish refreshing the page we just left.
      const interruptedBy = /is interrupted by another navigation to "([^"]+)"/.exec(String(error))?.[1];
      if (!useWebKit || attempt === 2 || (interruptedBy !== previousUrl && interruptedBy !== target)) throw error;
      await delay(750);
      continue;
    }
    if (response?.status() !== 500 && response?.status() !== 502 && response?.status() !== 503) break;
    await delay(750);
  }
  assert.equal(response?.status(), 200, `Fixture page ${pathname} did not load`);
  assert.equal(new URL(page.url()).pathname, pathname, "Fixture session did not reach the requested page");
}

async function waitForOperatorControl(operator, control, label) {
  const streamedError = operator.getByRole("heading", {
    name: /^(Não foi possível concluir esta operação|Não foi possível carregar a produção)$/,
  });
  // Next can stream an upstream error after already sending HTTP 200. Retry only
  // that explicit read failure; never retry a business action or hide a missing button.
  const readRetryDelays = [750, 1500, 3000, 6000];
  for (let attempt = 0; ; attempt++) {
    const state = await Promise.race([
      control.waitFor({ state: "visible" }).then(() => "ready"),
      streamedError.waitFor({ state: "visible" }).then(() => "read-error"),
    ]);
    if (state === "ready") return;
    const retryDelay = readRetryDelays[attempt];
    if (retryDelay === undefined) throw new Error(`Operator page still shows an upstream error before ${label}`);
    checks.operatorReadRetries = (checks.operatorReadRetries ?? 0) + 1;
    await delay(retryDelay);
    await openFixturePage(operator, new URL(operator.url()).pathname);
  }
}

function observeTransitions(operator, store, order, transitions) {
  const orderState = () => read(admin.from("orders").select("order_status,production_status,fulfillment_status,payment_status")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("id", order.id).single());
  async function advance(label, field, expected) {
    const orderForms = operator.locator("form").filter({
      has: operator.locator(`input[name="orderId"][value="${order.id}"]`),
    });
    const button = orderForms.getByRole("button", { name: label, exact: true });
    await waitForOperatorControl(operator, button, label);
    await button.click();
    let state;
    for (let attempt = 0; attempt < 25; attempt++) {
      state = await orderState();
      if (state[field] === expected) {
        checks[transitions] ??= {};
        checks[transitions][expected] = true;
        return;
      }
      await delay(400);
    }
    const feedback = await operator.getByRole("alert").allTextContents();
    assert.equal(state[field], expected, `${label} did not persist ${field}. ${feedback.join(" | ")}`);
  }

  return { advance, orderState };
}

async function placeCardPickup(customer, store, { name, phone, method }) {
  await openFixturePage(customer, `/m/${store.slug}`);
  await tabTo(customer, customer.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }));
  await customer.keyboard.press("Enter");
  await tabTo(customer, customer.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }));
  await customer.keyboard.press("Enter");
  await tabTo(customer, customer.getByRole("button", { name: /^Retirada/ }));
  await customer.keyboard.press("Enter");
  assert.equal(await customer.locator('input[name="paymentMethod"][value="pix"]').count(), 0);

  await tabTo(customer, customer.getByRole("textbox", { name: /^WhatsApp\b/ }));
  await customer.keyboard.type(phone);
  await tabTo(customer, customer.getByRole("textbox", { name: "Nome", exact: true }));
  await customer.keyboard.type(name);

  const paymentOptions = customer.locator('input[name="paymentMethod"]:enabled');
  const selected = paymentOptions.and(customer.locator(":checked"));
  const cardOption = paymentOptions.and(customer.locator(`input[value="${method}"]`));
  await tabTo(customer, await selected.count() ? selected : paymentOptions.first());
  if (await cardOption.evaluate(element => element === document.activeElement)) {
    await customer.keyboard.press("Space");
  } else {
    for (let attempt = 0, count = await paymentOptions.count(); attempt < count && !(await cardOption.isChecked()); attempt++) {
      await customer.keyboard.press("ArrowRight");
    }
  }
  assert.ok(await cardOption.isChecked(), `Payment ${method} could not be selected with the keyboard`);

  await tabTo(customer, customer.getByRole("button", { name: /Calcular total e revisar/ }));
  await customer.keyboard.press("Enter");
  await customer.waitForURL(url => url.searchParams.get("erro") === "total_updated");
  await tabTo(customer, customer.getByRole("button", { name: /Confirmar pedido/ }));
  await customer.keyboard.press("Enter");
  await customer.waitForURL(`**/m/${store.slug}/pedido/**`);
  await customer.locator('[aria-label="Progresso do pedido"] [aria-current="step"]').getByText("Pedido recebido", { exact: true }).waitFor();
  checks.cardCheckoutViaKeyboard = true;
}

async function verifyCardOrderExit(browser, operator, store, outcome) {
  const customer = await pageFor(browser);
  const rejected = outcome === "rejected";
  const phone = rejected ? "11977777777" : "11966666666";
  const name = rejected ? "Cliente Recusa" : "Cliente Cancelamento";
  const method = rejected ? "debit_card" : "credit_card";
  const reason = rejected ? "Item indisponível na loja de teste" : "Cancelamento solicitado na loja de teste";
  await placeCardPickup(customer, store, { name, phone, method });
  const selectOrder = () => read(admin.from("orders")
    .select("id,order_status,payment_status,total_cents,payment_method_snapshot,cancel_reason")
    .eq("organization_id", store.organization_id).eq("store_id", store.id)
    .eq("customer_name_snapshot", name).single());
  const order = await selectOrder();
  assert.equal(order.payment_method_snapshot, method);
  assert.equal(Number(order.total_cents), 2500);
  assert.equal(order.payment_status, "pending");
  const detail = `/pedidos/${order.id}`;
  const { advance } = observeTransitions(operator, store, order, `${outcome}Transitions`);
  await openFixturePage(operator, detail);
  if (!rejected) {
    await advance("Aceitar pedido", "order_status", "confirmed");
    await openFixturePage(operator, detail);
  }
  const reasonLabel = rejected ? "Motivo da recusa" : "Motivo do cancelamento";
  const reasonField = operator.getByLabel(reasonLabel);
  await waitForOperatorControl(operator, reasonField, reasonLabel);
  await reasonField.fill(reason);
  await advance(rejected ? "Recusar pedido" : "Cancelar pedido", "order_status", outcome);
  const terminal = await selectOrder();
  if (!rejected) assert.equal(terminal.cancel_reason, reason);
  const transition = await read(admin.from("order_state_history").select("reason")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("order_id", order.id)
    .eq("state_domain", "order").eq("to_state", outcome).single());
  assert.equal(transition.reason, reason);
  assert.notEqual(terminal.payment_status, "paid");
  await customer.reload();
  await customer.locator('[aria-label="Progresso do pedido"]').getByText(rejected ? "Pedido recusado" : "Pedido cancelado", { exact: true }).waitFor();
  await openFixturePage(operator, "/pedidos/historico");
  const entry = operator.locator("article").filter({ hasText: name });
  await entry.getByText(rejected ? "Recusado" : "Cancelado", { exact: true }).waitFor();
  await entry.locator(`a[href^="/pedidos/${order.id}"]`).waitFor();
  await customer.context().close();
}

async function verifyPriceChangeAtConfirmation(browser, store) {
  const shopper = await pageFor(browser);
  const scopeProduct = () => admin.from("products").select("id,price_cents")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("name", productName);
  const product = await read(scopeProduct().single());
  const setPrice = price => read(admin.from("products").update({ price_cents: price })
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("id", product.id)
    .select("id").single());
  const customerName = "Cliente Preço Revisado";
  const ordersForCustomer = () => read(admin.from("orders").select("total_cents")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("customer_name_snapshot", customerName));
  try {
    await openFixturePage(shopper, `/m/${store.slug}`);
    await shopper.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
    await shopper.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
    await shopper.getByRole("button", { name: /^Retirada/ }).click();
    await shopper.locator('input[name="name"]').fill(customerName);
    await shopper.locator('input[name="phone"]').fill("11944444444");
    await shopper.locator('input[name="paymentMethod"][value="cash"]').check();
    await shopper.getByRole("button", { name: /Calcular total e revisar/ }).click();
    const oldTotal = shopper.getByRole("button", { name: /Confirmar pedido.*25,00/ });
    await oldTotal.waitFor();
    await setPrice(2900);
    await oldTotal.click();
    const newTotal = shopper.getByRole("button", { name: /Confirmar pedido.*29,00/ });
    try {
      await newTotal.waitFor();
    } catch (error) {
      const url = new URL(shopper.url());
      const shownTotal = await shopper.locator('input[name="expectedTotalCents"]').evaluateAll(fields =>
        fields[0]?.value ?? null);
      console.log("CHECKOUT_REPRICE_FIXTURE_STATE", JSON.stringify({
        path: url.pathname, checkoutError: url.searchParams.get("erro"), shownTotal,
        orderCount: (await ordersForCustomer()).length,
      }));
      throw error;
    }
    assert.deepEqual(await ordersForCustomer(), []);
    await newTotal.click();
    await shopper.waitForURL(`**/m/${store.slug}/pedido/**`);
    const orders = await ordersForCustomer();
    assert.equal(orders.length, 1);
    assert.equal(Number(orders[0].total_cents), 2900);
    checks.changedPriceRequiresNewConfirmation = true;
  } finally {
    await setPrice(product.price_cents);
    await shopper.context().close();
  }
}

async function verifyPixProviderVisibility(browser, store) {
  const shopper = await pageFor(browser);
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const config = () => admin.from("order_payment_provider_configs");
  const provider = await read(config().insert({
    ...scope, provider: "mercado_pago", environment: "test", enabled: false,
    // These references do not resolve to credentials. The fixture only reads checkout.
    access_token_secret_id: randomUUID(), webhook_secret_id: randomUUID(),
  }).select("id").single());
  try {
    await openFixturePage(shopper, `/m/${store.slug}`);
    await shopper.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
    await shopper.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
    await shopper.getByRole("button", { name: /^Retirada/ }).click();
    const pixOption = shopper.locator('input[name="paymentMethod"][value="pix"]');
    assert.equal(await pixOption.count(), 0);
    await read(config().update({ enabled: true }).match(scope).eq("id", provider.id).select("id").single());
    await openFixturePage(shopper, `/m/${store.slug}/checkout`);
    await pixOption.waitFor();
    assert.ok(await pixOption.isEnabled());
    checks.pixVisibleOnlyWhenProviderEnabled = true;
  } finally {
    await read(config().delete().match(scope).eq("id", provider.id));
    await shopper.context().close();
  }
}

async function verifyScheduledPromotion(browser, store) {
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const product = await read(admin.from("products").select("id,price_cents").match(scope).eq("name", productName).single());
  const promotion = await read(admin.from("product_promotions").insert({
    ...scope, product_id: product.id, promotional_price_cents: 1900, weekdays: [0, 1, 2, 3, 4, 5, 6],
    label: "Oferta de homologação", active: true,
  }).select("id").single());
  const shopper = await pageFor(browser);
  const customerName = "Cliente Promoção";
  try {
    await openFixturePage(shopper, `/m/${store.slug}`);
    const promotions = shopper.locator("[data-menu-section]").filter({
      has: shopper.getByRole("heading", { name: /Promoções/ }),
    });
    const addProduct = shopper.getByRole("button", { name: `Adicionar ${productName} ao carrinho` });
    await promotions.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
    assert.equal(await addProduct.count(), 2);
    await shopper.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
    await shopper.getByRole("button", { name: /^Retirada/ }).click();
    await shopper.locator('input[name="name"]').fill(customerName);
    await shopper.locator('input[name="phone"]').fill("11944443333");
    await shopper.locator('input[name="paymentMethod"][value="cash"]').check();
    await shopper.getByRole("button", { name: /Calcular total e revisar/ }).click();
    await shopper.getByRole("button", { name: /Confirmar pedido.*19,00/ }).click();
    await shopper.waitForURL(`**/m/${store.slug}/pedido/**`);
    const order = await read(admin.from("orders").select("id,total_cents").match(scope).eq("customer_name_snapshot", customerName).single());
    const line = await read(admin.from("order_items").select("product_id,unit_base_price_cents").match(scope).eq("order_id", order.id).single());
    assert.equal(Number(order.total_cents), 1900);
    assert.deepEqual(line, { product_id: product.id, unit_base_price_cents: 1900 });

    await read(admin.from("product_promotions").update({ ends_on: "2000-01-01" }).match(scope).eq("id", promotion.id).select("id").single());
    await openFixturePage(shopper, `/m/${store.slug}`);
    assert.equal(await promotions.count(), 0);
    assert.equal(await addProduct.count(), 1);
    const storedLine = await read(admin.from("order_items").select("unit_base_price_cents").match(scope).eq("order_id", order.id).single());
    assert.equal(storedLine.unit_base_price_cents, 1900);
    checks.scheduledPromotionPricePersistedAndExpired = true;
  } finally {
    await read(admin.from("product_promotions").delete().match(scope).eq("id", promotion.id));
    await shopper.context().close();
  }
}

async function verifyRepeatedOptions(browser, store) {
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const product = await read(admin.from("products").select("id").eq("organization_id", store.organization_id)
    .eq("store_id", store.id).eq("name", productName).single());
  const group = await read(admin.from("modifier_groups").insert({
    ...scope, name: "Extras de homologação", min_selection: 2, max_selection: 3, required: true,
    selection_mode: "quantity_per_option",
  }).select("id").single());
  await read(admin.from("modifiers").insert([
    { ...scope, modifier_group_id: group.id, name: "Queijo de teste", price_cents: 200 },
    { ...scope, modifier_group_id: group.id, name: "Molho de teste", price_cents: 100 },
  ]));
  await read(admin.from("product_modifier_groups").insert({ ...scope, product_id: product.id, modifier_group_id: group.id }));
  const customer = await pageFor(browser);
  await customer.goto(`${app}/m/${store.slug}/produto/${product.id}`);
  const cheese = customer.getByRole("button", { name: "Adicionar uma unidade de Queijo de teste" });
  const sauce = customer.getByRole("button", { name: "Adicionar uma unidade de Molho de teste" });
  const submit = customer.locator('[aria-label="Quantidade e adicionar"] button[type="submit"]');
  await cheese.click();
  await submit.click();
  assert.equal(await customer.locator("fieldset input:invalid").count(), 1);
  await cheese.click();
  assert.equal(await customer.locator("fieldset input:invalid").count(), 0);
  await sauce.click();
  assert.ok(await cheese.isDisabled());
  assert.ok(await sauce.isDisabled());
  await submit.click();
  await customer.waitForURL(url => !url.pathname.endsWith(`/produto/${product.id}`));
  await customer.goto(`${app}/m/${store.slug}/carrinho`);
  const item = customer.locator("article").filter({ hasText: productName });
  await item.getByText(/2x Queijo de teste/).waitFor();
  await item.getByText(/Molho de teste/).waitFor();
  assert.match(await customer.locator('[aria-label="Continuar pedido"] strong').innerText(), /R\$\s*30,00/);
  await customer.getByRole("link", { name: /Continuar →/ }).click();
  await customer.getByRole("button", { name: /^Retirada/ }).click();
  await customer.locator('input[name="name"]').fill("Cliente Adicionais");
  await customer.locator('input[name="phone"]').fill("11933333333");
  await customer.locator('input[name="paymentMethod"][value="cash"]').check();
  await customer.getByRole("button", { name: /Calcular total e revisar/ }).click();
  await customer.getByRole("button", { name: /Confirmar pedido.*30,00/ }).click();
  await customer.waitForURL(url => url.pathname.startsWith(`/m/${store.slug}/pedido/`));

  const order = await read(admin.from("orders").select("id,total_cents")
    .match(scope).eq("customer_name_snapshot", "Cliente Adicionais").single());
  assert.equal(Number(order.total_cents), 3000);
  const orderItem = await read(admin.from("order_items").select("id").match(scope)
    .eq("order_id", order.id).single());
  const options = await read(admin.from("order_item_modifiers")
    .select("modifier_name_snapshot,quantity,unit_price_cents").match(scope)
    .eq("order_item_id", orderItem.id).order("modifier_name_snapshot"));
  assert.deepEqual(options.map(option => [option.modifier_name_snapshot, Number(option.quantity), Number(option.unit_price_cents)]), [
    ["Molho de teste", 1, 100],
    ["Queijo de teste", 2, 200],
  ]);
  await customer.getByText("Ver detalhes do pedido", { exact: true }).click();
  await customer.getByText(/2x Queijo de teste/).waitFor();
  await customer.getByText(/Molho de teste/).waitFor();
  checks.repeatedOptionsAndLimits = true;
  checks.repeatedOptionsPersistedInOrder = true;
  await customer.context().close();
}

async function verifyReturningCustomer(customer, store, pickupOrderId) {
  const pickup = await read(admin.from("orders").select("customer_id")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("id", pickupOrderId).single());
  assert.ok(pickup.customer_id);
  const locations = [
    { label: "Casa de teste", street: "Rua da Casa", number: "12", is_default: true },
    { label: "Trabalho de teste", street: "Rua do Trabalho", number: "34", is_default: false },
  ];
  await read(admin.from("customer_addresses").insert(locations.map(address => ({
    ...address, organization_id: store.organization_id, customer_id: pickup.customer_id,
    city: "São Paulo", state: "SP", district: "Centro", postal_code: "01001000",
  }))));
  await openFixturePage(customer, `/m/${store.slug}`);
  await customer.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
  await customer.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
  await customer.getByText(/Que bom te ver de novo/).waitFor();
  assert.equal(await customer.locator('input[name="name"]').inputValue(), "Cliente Homologação");
  await customer.getByRole("button", { name: /^Entrega/ }).click();
  // The quantity action saves the current shopper identity into the new checkout session.
  await customer.getByRole("button", { name: `Aumentar ${productName}` }).click();
  const addresses = customer.getByRole("radiogroup", { name: "Endereços salvos" });
  try {
    await addresses.getByText(/Rua da Casa, 12/).waitFor({ timeout: 10000 });
  } catch (error) {
    const sessions = await read(admin.from("checkout_sessions").select("customer_id,fulfillment_type")
      .eq("store_id", store.id).order("updated_at", { ascending: false }).limit(1));
    const fields = await customer.locator('input[name="fulfillmentType"],input[name="phone"]').evaluateAll(inputs =>
      inputs.map(input => [input.name, input.name === "phone" ? input.value.length : input.value]));
    throw new Error(JSON.stringify({ path: new URL(customer.url()).pathname, fields,
      matchingCustomer: sessions[0]?.customer_id === pickup.customer_id, mode: sessions[0]?.fulfillment_type,
      addressChoices: await addresses.getByRole("radio").count(),
      errors: await customer.getByRole("alert").allTextContents() }), { cause: error });
  }
  const workAddress = addresses.getByRole("radio", { name: /Trabalho de teste/ });
  await workAddress.check();
  await customer.locator('input[name="paymentMethod"][value="cash"]').check();
  await customer.getByRole("button", { name: /Calcular total e revisar/ }).click();
  await customer.waitForURL(url => url.searchParams.get("erro") === "total_updated");
  await workAddress.check();
  await customer.getByRole("button", { name: /Confirmar pedido/ }).click();
  await customer.waitForURL(`**/m/${store.slug}/pedido/**`);
  const order = await read(admin.from("orders")
    .select("customer_id,address_street_snapshot,address_number_snapshot,delivery_fee_cents,total_cents")
    .eq("organization_id", store.organization_id).eq("store_id", store.id)
    .eq("customer_id", pickup.customer_id).eq("fulfillment_type", "delivery").single());
  assert.equal(order.address_street_snapshot, "Rua do Trabalho");
  assert.equal(order.address_number_snapshot, "34");
  assert.equal(Number(order.delivery_fee_cents), 700);
  assert.equal(Number(order.total_cents), 5700);
  checks.returningCustomerUsedSecondAddress = true;
}

async function completePickup(operator, customer, store, order, name = "Cliente Homologação") {
  const detailPath = `/pedidos/${order.id}`;
  const trackingStep = customer.locator('[aria-label="Progresso do pedido"] [aria-current="step"]');
  await trackingStep.getByText("Pedido recebido", { exact: true }).waitFor();

  const { advance, orderState } = observeTransitions(operator, store, order, name === "Cliente Homologação" ? "pickupTransitions" : "cardPickupTransitions");

  for (const [label, field, expected] of [
    ["Aceitar pedido", "order_status", "confirmed"],
    ["Iniciar produção", "production_status", "preparing"],
    ["Marcar pronto", "production_status", "ready"],
    ["Liberar retirada", "fulfillment_status", "awaiting_pickup"],
  ]) {
    await openFixturePage(operator, detailPath);
    await advance(label, field, expected);
  }
  await customer.reload();
  await trackingStep.getByText("Pronto para retirada", { exact: true }).waitFor();
  await openFixturePage(operator, detailPath);
  await advance("Cliente retirou", "fulfillment_status", "picked_up_by_customer");

  // Use a separate board tab so the preceding detail action finishes on its own page.
  const paymentBoard = await operator.context().newPage();
  try {
    await openFixturePage(paymentBoard, "/pedidos");
    // The server renders the payment button before the board is interactive.
    // A realtime state change confirms that the client has mounted.
    await paymentBoard.locator('.operational-realtime-status[data-status]:not([data-status="connecting"])')
      .first().waitFor({ state: "attached" });
    const posts = [];
    const boardPath = new URL(paymentBoard.url()).pathname;
    const onResponse = response => {
      if (response.request().method() === "POST" && new URL(response.url()).pathname === boardPath) {
        posts.push({ status: response.status(), action: Boolean(response.request().headers()["next-action"]) });
      }
    };
    const onFailed = request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === boardPath) {
        posts.push({ failure: request.failure()?.errorText });
      }
    };
    paymentBoard.on("response", onResponse);
    paymentBoard.on("requestfailed", onFailed);
    const payment = observeTransitions(paymentBoard, store, order, name === "Cliente Homologação" ? "pickupTransitions" : "cardPickupTransitions");
    try {
      await payment.advance("Marcar pago", "payment_status", "paid");
    } catch (error) {
      console.log("PAYMENT_BOARD_REQUESTS", JSON.stringify({ browser: checks.browser, posts }));
      throw error;
    } finally {
      paymentBoard.off("response", onResponse);
      paymentBoard.off("requestfailed", onFailed);
    }
  } finally {
    await paymentBoard.close();
  }
  await openFixturePage(operator, detailPath);
  await advance("Concluir pedido", "order_status", "completed");
  await openFixturePage(operator, "/pedidos/historico");
  const history = operator.locator("article").filter({ hasText: name });
  await history.getByText("Finalizado", { exact: true }).waitFor();
  await history.locator(`a[href^="/pedidos/${order.id}"]`).waitFor();

  await customer.reload();
  await trackingStep.getByText("Retirado", { exact: true }).waitFor();
  assert.deepEqual(await orderState(), {
    order_status: "completed", production_status: "ready", fulfillment_status: "picked_up_by_customer", payment_status: "paid",
  });
}

const segmentLabels = {
  restaurant: "Restaurante / Lanchonete",
  gas: "Revenda de gás",
  generic_commerce: "Outro comércio",
};

const planLabels = { essential: "Essencial", professional: "Profissional", management: "Completo" };

async function signupFixture(browser, planKey, businessType = "restaurant", entryPlanKey = planKey) {
  const email = `commercial-${businessType}-${entryPlanKey}-${planKey}-${unique}@example.com`;
  const shopName = `Loja ${businessType} ${entryPlanKey} ${planKey} ${unique}`;
  const owner = await pageFor(browser);
  await owner.goto(`${app}/?utm_source=instagram&utm_medium=paid_social&utm_campaign=homologacao`);
  const exploresProduct = businessType === "restaurant" && entryPlanKey === "essential";
  if (exploresProduct) {
    const links = [
      [owner.getByRole("navigation", { name: "Links do rodapé" }).getByRole("link", { name: "Como funciona" }), "/como-funciona"],
      [owner.getByRole("link", { name: "E depois do pedido?" }), "/pedidos-e-atendimento"],
      [owner.getByRole("link", { name: "Ver entrega e fidelização" }), "/entrega-e-fidelizacao"],
      [owner.getByRole("link", { name: "Ver todos os recursos", exact: true }), "/recursos"],
      [owner.getByRole("link", { name: "Ver planos", exact: true }), "/planos"],
    ];
    for (const [link, pathname] of links) {
      await Promise.all([owner.waitForURL(url => url.pathname === pathname), link.click()]);
      const params = new URL(owner.url()).searchParams;
      assert.equal(params.get("utm_source"), "instagram", pathname);
      assert.equal(params.get("utm_medium"), "paid_social", pathname);
      assert.equal(params.get("utm_campaign"), "homologacao", pathname);
    }
  } else {
    await owner.getByRole("link", { name: "Criar minha conta", exact: true }).first().click();
  }
  const plan = owner.locator(`a[href^="/cadastro?plan=${entryPlanKey}"]`).first();
  await plan.click();
  await owner.locator('input[name="email"]').fill(email);
  await owner.locator('input[name="password"]').fill(`PedeAqui!${unique}Q7`);
  await owner.getByRole("button", { name: "Começar teste grátis" }).click();
  await owner.waitForURL(url => url.pathname === "/login" && url.searchParams.get("status") === "check_email");
  checks.registrationSubmitted = true;

  const html = await findSignupEmail(email);
  const link = await owner.evaluate(emailHtml => {
    const document = new DOMParser().parseFromString(emailHtml, "text/html");
    return [...document.querySelectorAll("a[href]")].map(item => item.href).find(href => href.includes("/auth/v1/verify"));
  }, html);
  assert.ok(link, "Signup email contains a verification link");
  const verificationUrl = new URL(link);
  assert.ok([fixtureSupabase, supabase].includes(verificationUrl.origin));
  const browserVerificationUrl = new URL(verificationUrl.pathname + verificationUrl.search, supabase);
  const callbackUrl = new URL(verificationUrl.searchParams.get("redirect_to"));
  assert.equal(callbackUrl.origin, app);
  assert.equal(callbackUrl.pathname, "/auth/callback");
  try {
    await owner.context().unroute(isExternalFixtureUrl, blockExternalFixtureRequest);
    await owner.goto(browserVerificationUrl.href, { waitUntil: "domcontentloaded" });
    await owner.waitForURL(url => url.pathname === "/onboarding" && url.searchParams.get("plan") === entryPlanKey, {
      waitUntil: "domcontentloaded", timeout: 10_000,
    });
  } catch {
    throw new Error(`E-mail confirmation stopped before onboarding at ${new URL(owner.url()).pathname}`);
  } finally {
    await owner.context().route(isExternalFixtureUrl, blockExternalFixtureRequest);
  }
  checks.emailConfirmed = true;
  const signups = await read(admin.auth.admin.listUsers({ page: 1, perPage: 1000 }));
  const registrant = signups.users.find(user => user.email === email);
  assert.ok(registrant, "The disposable signup exists");
  assert.deepEqual(registrant.user_metadata.signup_attribution, {
    utm_source: "instagram", utm_medium: "paid_social", utm_campaign: "homologacao",
  });
  checks.instagramAttributionPersisted = true;
  if (exploresProduct) console.log("INSTAGRAM_MARKETING_NAVIGATION_OK");

  const companyName = `Empresa Comercial ${unique}`;
  await owner.getByLabel("Nome da empresa").fill(companyName);
  assert.equal(await owner.locator('input[name="organizationName"]').inputValue(), companyName);
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByLabel("Nome da unidade").fill(shopName);
  assert.equal(await owner.locator('input[name="storeName"]').inputValue(), shopName);
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Qual é o seu tipo de negócio?" }).waitFor();
  await owner.getByRole("radio", { name: segmentLabels[businessType] }).check();
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Confirme seu plano" }).waitFor();
  const planField = owner.locator('input[name="planKey"]');
  assert.equal(await planField.inputValue(), entryPlanKey);
  if (entryPlanKey !== planKey) {
    const selectedPlan = owner.getByRole("radio", { name: planLabels[planKey] });
    await selectedPlan.check();
  }
  assert.equal(await planField.inputValue(), planKey);
  await owner.getByRole("button", { name: "Continuar", exact: true }).click();
  await owner.getByRole("heading", { name: "Confira antes de criar" }).waitFor();
  await owner.getByRole("button", { name: "Criar e começar teste" }).click();
  await owner.waitForURL(url => url.pathname === "/dashboard");

  const store = await read(admin.from("stores").select("id,organization_id,slug,business_type").eq("name", shopName).single());
  assert.equal(store.business_type, businessType);
  const subscription = await read(admin.from("organization_subscriptions")
    .select("status,trial_ends_at,plan_id,plan_version_id").eq("organization_id", store.organization_id).single());
  assert.equal(subscription.status, "trialing");
  assert.ok(Date.parse(subscription.trial_ends_at) > Date.now());
  checks.storeAndTrialCreated = true;
  return { owner, store, subscription };
}

const coreModules = ["dashboard", "orders", "catalog", "customers", "settings"];
const professionalModules = [...coreModules, "conversations", "deliveries", "driver", "growth", "production"];
const completeModules = [...professionalModules, "pdv", "cash", "finance", "inventory", "suppliers", "purchases", "team", "scale"];
const expectedPlans = {
  restaurant: { essential: coreModules, professional: professionalModules, management: [...completeModules, "dining"] },
  gas: { essential: coreModules, professional: [...professionalModules, "gas_containers"], management: [...completeModules, "gas_containers"] },
  generic_commerce: { essential: coreModules, professional: professionalModules, management: completeModules },
};

async function verifyTeamActions(owner, store) {
  const organization_id = store.organization_id;
  const { user_id: invited_by } = await read(admin.from("organization_members")
    .select("user_id").eq("organization_id", organization_id).single());
  const { id: role_id } = await read(admin.from("roles")
    .select("id").eq("organization_id", organization_id).neq("key", "owner").limit(1).single());
  const email = `equipe-${unique}@example.com`;
  const name = "João da Silva";
  const { user } = await read(admin.auth.admin.createUser({
    email, email_confirm: true, user_metadata: { full_name: name },
  }));
  const member = await read(admin.from("organization_members")
    .insert({ organization_id, role_id, user_id: user.id, status: "active" }).select("id").single());
  const inviteEmail = `convite-${unique}@example.com`;
  const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const invite = await read(admin.from("invitations").insert({
    organization_id, role_id, invited_by, email: inviteEmail, token_hash: randomUUID(),
    store_ids: [store.id], expires_at: expiry,
  }).select("id").single());

  const secondStore = await read(admin.from("stores").insert({
    organization_id, name: "Unidade adicional", slug: `equipe-${unique}`, status: "active",
  }).select("id").single());

  await openFixturePage(owner, "/equipe");
  await waitForOperatorControl(owner, owner.getByRole("heading", { name: "Equipe", level: 1 }), "Equipe");
  const storeInputs = owner.locator('input[name="storeIds"]');
  const storeIds = await storeInputs.evaluateAll(inputs => inputs.map(input => input.id));
  assert.equal(storeIds.length, 2);
  assert.equal(new Set(storeIds).size, 2);
  const secondCheckbox = storeInputs.and(owner.locator(`input[value="${secondStore.id}"]`));
  const wasChecked = await secondCheckbox.isChecked();
  await owner.getByText("Unidade adicional", { exact: true }).last().click();
  assert.equal(await secondCheckbox.isChecked(), !wasChecked, "Second store label did not toggle its own input");
  checks.distinctStoreFieldLabels = true;
  console.log("FORM_FIELD_LABELS_OK");
  const memberCard = owner.locator("article").filter({ hasText: name });
  await memberCard.getByText(email, { exact: true }).waitFor();
  const inviteCard = owner.locator("article").filter({ hasText: inviteEmail });
  for (const [card, label] of [[memberCard, "Suspender acesso"], [inviteCard, "Cancelar convite"]]) {
    const action = card.getByRole("button", { name: label, exact: true });
    await action.waitFor({ state: "hidden" });
    await card.locator("summary").press("Enter");
    await action.click();
    const dialog = owner.getByRole("dialog", { name: `${label}?` });
    await dialog.getByRole("button", { name: "Voltar" }).click();
    await dialog.waitFor({ state: "hidden" });
  }
  const savedMember = await read(admin.from("organization_members").select("status")
    .eq("organization_id", organization_id).eq("id", member.id).single());
  const savedInvite = await read(admin.from("invitations").select("expires_at")
    .eq("organization_id", organization_id).eq("id", invite.id).single());
  assert.equal(savedMember.status, "active");
  assert.equal(Date.parse(savedInvite.expires_at), Date.parse(expiry));
  checks.teamActions = { savedName: true, actionsMenu: true, confirmationDismissed: true };
  console.log("TEAM_ACTIONS_OK", JSON.stringify(checks.teamActions));
}

async function verifyGrowthOverview(owner, store) {
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const scheduled_at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await read(admin.from("campaigns").insert([
    { ...scope, name: "Campanha rascunho", status: "draft" },
    { ...scope, name: "Campanha agendada", status: "scheduled", scheduled_at },
    { ...scope, name: "Campanha pausada", status: "scheduled", scheduled_at, paused_at: new Date().toISOString() },
  ]));
  await openFixturePage(owner, "/crescimento");
  await waitForOperatorControl(owner, owner.getByRole("heading", { name: "Faça seus clientes voltarem", level: 1, exact: true }), "Crescimento");
  const metric = owner.getByText("Campanhas agendadas ou em execução", { exact: true }).locator("..");
  assert.equal(await metric.locator("strong").textContent(), "1");
  await owner.getByRole("link", { name: "Campanhas", exact: true }).click();
  await owner.getByText("1 agendada ou em execução", { exact: true }).waitFor();
  await owner.locator("article").filter({ hasText: "Campanha pausada" }).getByText("Pausada", { exact: true }).waitFor();
  await owner.locator("article").filter({ hasText: "Campanha rascunho" }).getByText("Rascunho", { exact: true }).waitFor();
  await owner.getByRole("link", { name: "Fidelidade", exact: true }).click();
  await owner.locator("summary").filter({ hasText: "Editar regras de fidelidade" }).press("Enter");
  await owner.getByRole("checkbox", { name: "Ativar cashback", exact: true }).waitFor();
  await owner.getByRole("textbox", { name: "Percentual de cashback por compra", exact: true }).waitFor();
  await owner.getByRole("textbox", { name: "Valor da compra por ponto", exact: true }).waitFor();
  checks.growthOverview = { scheduledCountMatchesStatuses: true, loyaltyFieldsHaveSeparateLabels: true };
  console.log("GROWTH_OVERVIEW_OK", JSON.stringify(checks.growthOverview));
}

async function verifyPendingModuleRequest(owner, store) {
  const organizationId = store.organization_id;
  const subscriptions = () => read(admin.from("organization_subscriptions")
    .select("id,agreed_price_cents,plan_version_id").eq("organization_id", organizationId).single());
  const financeModules = () => read(admin.from("store_modules")
    .select("enabled").eq("organization_id", organizationId).eq("store_id", store.id).eq("module_key", "finance"));
  const before = await subscriptions();
  assert.ok((await financeModules()).every(module => !module.enabled));

  await owner.goto(`${app}/financeiro`, { waitUntil: "domcontentloaded" });
  await owner.waitForURL(url => url.pathname === "/recurso-indisponivel" && url.searchParams.get("module") === "finance" && url.searchParams.get("reason") === "not_in_plan");
  const configure = owner.getByRole("link", { name: "Configurar módulos", exact: true });
  assert.match(await configure.getAttribute("href"), /module=finance/);
  await configure.click();
  const finance = owner.getByRole("article", { name: "Financeiro", exact: true });
  await owner.waitForFunction(() => document.activeElement?.id === "resource-finance");
  assert.equal(await finance.getByRole("button", { name: "Ativar", exact: true }).count(), 0);
  await Promise.all([
    owner.waitForURL(url => url.pathname === "/configuracoes/modulos" && (url.searchParams.has("success") || url.searchParams.has("error"))),
    finance.getByRole("button", { name: "Solicitar ativação", exact: true }).click(),
  ]);
  const outcome = new URL(owner.url()).searchParams;
  assert.equal(outcome.get("success"), "request_created", `Addon request outcome: ${outcome.get("error") ?? "unknown"}`);
  await owner.getByRole("status").filter({ hasText: "Solicitação enviada." }).waitFor();
  await finance.getByText("Solicitação enviada", { exact: true }).waitFor();

  const request = await read(admin.from("subscription_change_requests").select("id,status,requested_store_id,proposed_base_price_cents,proposed_addons_price_cents,proposed_total_price_cents")
    .eq("organization_id", organizationId).eq("subscription_id", before.id).eq("change_type", "add_on").single());
  assert.equal(request.status, "draft");
  assert.equal(request.requested_store_id, store.id);
  assert.ok(request.proposed_addons_price_cents > 0);
  assert.equal(request.proposed_total_price_cents, request.proposed_base_price_cents + request.proposed_addons_price_cents);
  assert.deepEqual(await subscriptions(), before);
  assert.deepEqual(await read(admin.from("subscription_addons").select("id").eq("subscription_id", before.id)), []);
  assert.ok((await financeModules()).every(module => !module.enabled));

  await owner.goto(`${app}/financeiro`, { waitUntil: "domcontentloaded" });
  await owner.waitForURL(url => url.pathname === "/recurso-indisponivel" && url.searchParams.get("module") === "finance" && url.searchParams.get("reason") === "not_in_plan");
  const otherStore = await read(admin.from("stores").insert({
    organization_id: organizationId, name: "Outra loja de teste", slug: `outro-recurso-${unique}`, status: "active",
  }).select("id").single());
  await read(admin.from("subscription_change_requests").update({ requested_store_id: otherStore.id })
    .eq("organization_id", organizationId).eq("id", request.id).select("id").single());
  await openFixturePage(owner, "/configuracoes/modulos");
  await finance.getByRole("button", { name: "Solicitar ativação", exact: true }).waitFor();
  checks.pendingModuleRequest = { draftOnly: true, priceUnchanged: true, routesRemainDenied: true, scopedToStore: true };
  console.log("PENDING_MODULE_REQUEST_OK", JSON.stringify(checks.pendingModuleRequest));
}

async function verifyPlanEntitlements(browser, businessType, planKey, expectedModules, entryPlanKey = planKey) {
  const { owner, store, subscription } = await signupFixture(browser, planKey, businessType, entryPlanKey);
  try {
    const fixture = `${businessType}/${planKey}`;
    const plan = await read(admin.from("plans").select("id,current_version_id").eq("key", planKey).single());
    assert.equal(subscription.plan_id, plan.id, `Wrong subscription plan for ${fixture}`);
    assert.equal(subscription.plan_version_id, plan.current_version_id, `Wrong subscription version for ${fixture}`);
    const modules = await read(admin.from("store_modules").select("module_key,enabled")
      .eq("organization_id", store.organization_id).eq("store_id", store.id));
    const enabled = modules.filter(module => module.enabled).map(module => module.module_key).sort();
    assert.deepEqual(enabled, [...expectedModules].sort(), `Unexpected modules for ${fixture}`);
    const productionHeading = { restaurant: "Produção", gas: "Separação", generic_commerce: "Operação" }[businessType];
    const routes = [
      ["dashboard", "/dashboard", "Início"],
      ["catalog", "/cardapio/disponibilidade", "Disponibilidade agora", "region"],
      ["orders", "/pedidos", "Pedidos"],
      ["customers", "/clientes", "Clientes"],
      ["settings", "/configuracoes", "Configure seu negócio"],
      ["conversations", "/conversas", "Conversas"],
      ["production", "/producao", productionHeading],
      ["deliveries", "/entregas", "Entregas"],
      ["driver", "/configuracoes/entregadores", "Entregadores"],
      ["growth", "/crescimento", "Faça seus clientes voltarem"],
      ["pdv", "/pdv", "PDV"],
      ["cash", "/caixa", "Caixa"],
      ["finance", "/financeiro", "Financeiro"],
      ["inventory", "/estoque", "Estoque"],
      ["suppliers", "/fornecedores", "Fornecedores"],
      ["purchases", "/compras", "Compras"],
      ["team", "/equipe", "Equipe"],
      ["scale", "/escala", "Plano e unidades"],
      ["dining", "/salao", "Salão e mesas"],
      ["gas_containers", "/vasilhames", "Vasilhames"],
      ["fiscal", "/fiscal", "Fiscal"],
    ];
    for (const [module, pathname, label, role = "heading"] of routes) {
      const allowed = expectedModules.includes(module);
      await Promise.all([
        owner.waitForURL(url => allowed
          ? url.pathname === pathname
          : url.pathname === "/recurso-indisponivel" && url.searchParams.get("module") === module),
        owner.goto(`${app}${pathname}`, { waitUntil: "domcontentloaded" }),
      ]);
      if (allowed) {
        const selector = role === "heading"
          ? owner.getByRole(role, { name: label, exact: true, level: 1 })
          : owner.getByRole(role, { name: label, exact: true });
        await waitForOperatorControl(owner, selector, label);
        assert.equal(await owner.getByRole("heading", { name: "Não foi possível concluir esta operação", exact: true }).count(), 0);
      }
      if (allowed && module === "scale" && businessType === "restaurant") {
        await owner.getByText("Gestão de várias unidades", { exact: true }).waitFor();
        await owner.getByText("Domínios personalizados", { exact: true }).first().waitFor();
        await owner.getByText("Em teste", { exact: true }).waitFor();
        await owner.getByRole("textbox", { name: "Nome do grupo" }).waitFor();
        const originalViewport = owner.viewportSize();
        checks.planUnitsLayouts = [];
        for (const theme of ["light", "dark"]) {
          await owner.emulateMedia({ colorScheme: theme });
          await owner.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
          for (const width of [320, 768, 1366]) {
            await owner.setViewportSize({ width, height: 900 });
            checks.planUnitsLayouts.push(await measureLayout(owner, { theme, width, view: "plano e unidades" }));
          }
        }
        await owner.setViewportSize(originalViewport);
        await owner.emulateMedia({ colorScheme: null });
        console.log("PLAN_UNITS_LAYOUT_OK", JSON.stringify({ cases: checks.planUnitsLayouts.length }));
      }
    }
    // Continue with the rest of the paid feature entry points. An included
    // feature may require setup (such as a driver assignment), so this matrix
    // checks its plan state above and verifies direct URL denial when excluded.
    const otherModuleRoutes = [
      ["conversations", "/conversas"], ["conversations", "/configuracoes/conversas"],
      ["deliveries", "/entregas"], ["driver", "/entregador"], ["driver", "/configuracoes/entregadores"],
      ["growth", "/crescimento"], ["cash", "/caixa"], ["cash", "/configuracoes/caixa"],
      ["suppliers", "/fornecedores"], ["purchases", "/compras"], ["team", "/equipe"],
      ["dining", "/configuracoes/salao"],
    ];
    const denied = otherModuleRoutes
      .filter(([module, path]) => !expectedModules.includes(module) && !routes.some(([, checked]) => checked === path));
    for (const [module, path] of denied) {
      await Promise.all([
        owner.waitForURL(url => url.pathname === "/recurso-indisponivel" && url.searchParams.get("module") === module),
        owner.goto(`${app}${path}`, { waitUntil: "domcontentloaded" }),
      ]);
    }
    checks.deniedPlanRoutes ??= {};
    checks.deniedPlanRoutes[`${fixture}:${entryPlanKey}`] = denied.map(([, path]) => path);
    if (businessType === "restaurant" && planKey === "essential" && entryPlanKey === planKey) await verifyPendingModuleRequest(owner, store);
    if (businessType === "restaurant" && planKey === "management") {
      await verifyTeamActions(owner, store);
      await verifyGrowthOverview(owner, store);
    }
    console.log("COMMERCIAL_PLAN_ROUTES_OK", JSON.stringify({ fixture, entryPlanKey, routes: routes.length }));
    return enabled;
  } finally {
    await owner.context().close();
  }
}

async function prepareOrderFixture(browser) {
  const { owner: signup, store } = await signupFixture(browser, "essential");
  // WebKit can cancel in-flight Next.js prefetches during a hard navigation.
  // Open the editor in the same authenticated context with a fresh document.
  const owner = await signup.context().newPage();
  await signup.close();

  const clientErrors = [];
  owner.on("pageerror", error => clientErrors.push({ name: error.name, message: error.message.slice(0, 300) }));
  await openFixturePage(owner, "/cardapio/produtos/novo");
  const productNameField = owner.getByRole("textbox", { name: /^Nome(?:\s+Obrigatório)?$/ });
  const productPriceField = owner.getByRole("textbox", { name: /^Preço(?:\s+Obrigatório)?$/ });
  const readError = owner.getByRole("heading", { name: "Não foi possível concluir esta operação", exact: true });
  await owner.waitForLoadState("load");
  try {
    for (let attempt = 0; ; attempt++) {
      await waitForOperatorControl(owner, productNameField, "Nome do produto");
      try {
        await productNameField.fill(productName, { timeout: 5000 });
        await productPriceField.fill("25,00", { timeout: 5000 });
        assert.equal(await productNameField.inputValue(), productName);
        assert.equal(await productPriceField.inputValue(), "25,00");
        break;
      } catch (error) {
        if (attempt >= 2 || !await readError.isVisible()) throw error;
        await openFixturePage(owner, "/cardapio/produtos/novo");
        await owner.waitForLoadState("load");
      }
    }
  } catch (error) {
    const editorFields = await owner.locator("main input[name]").evaluateAll(fields => fields.map(field => field.name));
    const headings = await owner.getByRole("heading").allTextContents();
    const mainText = await owner.locator("main").evaluateAll(elements => elements[0]?.innerText.slice(0, 350) ?? null);
    console.log("PRODUCT_EDITOR_FIXTURE_STATE", JSON.stringify({
      path: new URL(owner.url()).pathname, editorFields, headings, mainText, clientErrors,
    }));
    throw error;
  }
  const closeGuide = owner.getByRole("button", { name: "Fechar guia", exact: true });
  if (await closeGuide.isVisible()) {
    await closeGuide.click();
    await closeGuide.waitFor({ state: "hidden" });
    checks.onboardingGuideDismissed = true;
  }
  await owner.getByRole("button", { name: "Salvar produto" }).click();
  await owner.getByRole("status").filter({ hasText: /produto.*(criado|salvo|cadastro)/i }).waitFor();
  await preparePickup(store);
  return { owner, store };
}

async function verifyCheckoutErrorFocus(browser, store) {
  const shopper = await pageFor(browser);
  try {
    await openFixturePage(shopper, `/m/${store.slug}`);
    await shopper.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
    await shopper.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
    await shopper.getByRole("button", { name: /^Retirada/ }).click();
    await shopper.getByRole("textbox", { name: "WhatsApp", exact: true }).fill("123");
    await shopper.getByRole("textbox", { name: "Nome", exact: true }).fill("Cliente Validação");
    await shopper.getByRole("radio", { name: /Dinheiro/ }).check();
    await shopper.getByRole("button", { name: /Calcular total e revisar/ }).click();
    await shopper.waitForURL(url => url.searchParams.get("erro") === "invalid_phone");
    const field = shopper.locator('input[name="phone"][aria-invalid="true"]:focus');
    await field.waitFor();
    const description = await field.getAttribute("aria-describedby");
    assert.ok(description?.split(" ").includes("erro-dados"));
    assert.equal(await shopper.locator("#erro-dados").innerText(), "Informe um WhatsApp válido.");
    const persistedOrders = await read(admin.from("orders").select("id").eq("store_id", store.id));
    assert.deepEqual(persistedOrders, []);
    checks.invalidPhoneFocusedAndDescribed = true;
  } finally {
    await shopper.context().close();
  }
}

async function interruptRealtimeOnOrder(operator, incoming, submitOrder) {
  const companion = await operator.context().newPage();
  const liveBadge = (page, state) => page.locator(`.operational-realtime-status[data-status="${state}"]:visible`);
  const diagnostics = { operatorSocketAttempts: 0, companionSocketAttempts: 0, serverReplies: {} };
  let operatorSocket;
  let pauseRealtime = false;
  const isLocalRealtime = url => url.host === new URL(supabase).host && url.pathname === "/realtime/v1/websocket";
  companion.on("websocket", socket => {
    if (isLocalRealtime(new URL(socket.url()))) diagnostics.companionSocketAttempts += 1;
  });
  await operator.routeWebSocket(isLocalRealtime, async socket => {
    diagnostics.operatorSocketAttempts += 1;
    if (pauseRealtime) {
      await socket.close({ code: 1011, reason: "Isolated fixture network interruption" });
      return;
    }
    operatorSocket = socket;
    const server = socket.connectToServer();
    server.onMessage(message => {
      socket.send(message);
      if (typeof message !== "string") return;
      try {
        const frame = JSON.parse(message);
        const [topic, event, body] = Array.isArray(frame) ? frame.slice(2) : [frame.topic, frame.event, frame.payload];
        if (typeof topic === "string" && topic.includes("operational:orders:") && event === "phx_reply") {
          const status = body?.status === "ok" ? "ok" : "error";
          diagnostics.serverReplies[status] = (diagnostics.serverReplies[status] ?? 0) + 1;
        }
      } catch {
        // The diagnostic only counts recognized Phoenix replies.
      }
    });
  });
  try {
    await Promise.all([openFixturePage(operator, "/pedidos"), openFixturePage(companion, "/pedidos")]);
    const companionOrder = companion.getByText("Cliente Homologação", { exact: true }).filter({ visible: true });
    await Promise.all([
      liveBadge(operator, "connected").waitFor({ timeout: 45_000 }),
      liveBadge(companion, "connected").waitFor({ timeout: 45_000 }),
    ]);
    assert.ok(operatorSocket, "The disposable orders panel opened a real Realtime socket");
    pauseRealtime = true;
    await operatorSocket.close({ code: 1011, reason: "Isolated fixture network interruption" });
    await liveBadge(operator, "degraded").waitFor();
    await submitOrder();
    await Promise.all([incoming.waitFor({ timeout: 45_000 }), companionOrder.waitFor({ timeout: 45_000 })]);
    assert.equal(await liveBadge(operator, "degraded").count(), 1);
    assert.equal(await liveBadge(companion, "connected").count(), 1);
    pauseRealtime = false;
    await liveBadge(operator, "connected").waitFor({ timeout: 60_000 });
    assert.equal(await incoming.count(), 1);
    assert.equal(await companionOrder.count(), 1);
  } catch (error) {
    const readBadge = async page => page.locator(".operational-realtime-status").evaluateAll(items => items.map(item => item.dataset.status));
    const [operatorStates, companionStates] = await Promise.all([readBadge(operator), readBadge(companion)]);
    console.log("REALTIME_FIXTURE_STATE", JSON.stringify({ ...diagnostics, operatorStates, companionStates }));
    throw error;
  } finally {
    await companion.close();
  }
}


async function verifyOrderJourney(browser, { verifyRealtime = false } = {}) {
  const { owner, store } = await prepareOrderFixture(browser);
  if (!verifyRealtime) {
    await verifySoldOutCart(browser, store);
    await verifyCheckoutErrorFocus(browser, store);
  }

  const customer = await pageFor(browser);
  await openFixturePage(customer, `/m/${store.slug}`);
  await customer.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
  await customer.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
  await customer.waitForURL(`**/m/${store.slug}/checkout`);
  checks.productPublished = true;

  const phoneField = customer.getByRole("textbox", { name: /^WhatsApp\b/ });
  const nameField = customer.getByRole("textbox", { name: "Nome", exact: true });
  const cashOption = customer.getByRole("radio", { name: /Dinheiro/ });
  const reviewButton = customer.getByRole("button", { name: /Calcular total e revisar/ });
  await tabTo(customer, phoneField);
  await customer.keyboard.type("11999999999");
  await tabTo(customer, nameField);
  await customer.keyboard.type("Cliente Homologação");
  await tabTo(customer, cashOption);
  await customer.keyboard.press("Space");
  assert.ok(await cashOption.isChecked());
  const axe = await new AxeBuilder({ page: customer }).include("#checkout-expresso").analyze();
  const serious = axe.violations.filter(violation => ["critical", "serious"].includes(violation.impact));
  checks.checkoutAxeViolations = serious.map(({ id, impact, nodes }) => ({
    id, impact, targets: nodes.map(node => node.target),
  }));
  assert.deepEqual(checks.checkoutAxeViolations, []);
  await tabTo(customer, reviewButton);
  await customer.keyboard.press("Enter");
  await customer.waitForURL(url => url.searchParams.get("erro") === "total_updated");
  const ordersBeforeConfirmation = await read(admin.from("orders").select("id").eq("store_id", store.id));
  assert.equal(ordersBeforeConfirmation.length, 0);
  checks.checkoutReviewViaKeyboard = true;
  const checkoutUrl = customer.url();
  const setAcceptingOrders = acceptingOrders => read(admin.from("store_menu_settings")
    .update({ accepting_orders: acceptingOrders, paused_at: acceptingOrders ? null : new Date().toISOString() })
    .eq("organization_id", store.organization_id).eq("store_id", store.id).select("store_id").single());
  await setAcceptingOrders(false);
  try {
    await customer.reload();
    await customer.getByText(/A loja não está recebendo pedidos agora/).waitFor();
    const checkoutButton = customer.getByRole("button", { name: /Calcular total e revisar|Confirmar pedido/ });
    await checkoutButton.waitFor();
    assert.ok(await checkoutButton.isDisabled());
    const pausedOrders = await read(admin.from("orders").select("id").eq("store_id", store.id));
    assert.deepEqual(pausedOrders, []);
    checks.pausedCheckoutBlockedExistingCart = true;
  } finally {
    await setAcceptingOrders(true);
  }
  await customer.goto(checkoutUrl);
  const operator = await pageFor(browser, {
    viewport: { width: 1366, height: 900 }, storageState: await owner.context().storageState(),
    // Only for the isolated Chromium fixture; the application uses wss in production.
    bypassCSP: verifyRealtime,
  });
  await owner.context().close();
  const alertFeedReady = operator.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/order-alert/events" && response.ok(),
    { timeout: 60_000 }).then(() => null, error => error);
  const incoming = operator.getByText("Cliente Homologação", { exact: true }).filter({ visible: true });
  const submitOrder = async () => {
    const alertFeedError = await alertFeedReady;
    if (alertFeedError) throw alertFeedError;
    assert.equal(await incoming.count(), 0);
    await customer.getByRole("button", { name: /Confirmar pedido/ }).dblclick();
    await customer.waitForURL(`**/m/${store.slug}/pedido/**`);
  };
  if (verifyRealtime) {
    await interruptRealtimeOnOrder(operator, incoming, submitOrder);
    const orders = await read(admin.from("orders").select("id").eq("organization_id", store.organization_id).eq("store_id", store.id));
    assert.equal(orders.length, 1);
    checks.orderVisibleOnceInBothTabsDespiteRealtimeInterruption = true;
    return;
  }
  await openFixturePage(operator, "/pedidos");
  await submitOrder();
  const orders = await read(admin.from("orders").select("id,display_number,fulfillment_type,payment_method_snapshot,total_cents")
    .eq("organization_id", store.organization_id).eq("store_id", store.id));
  assert.equal(orders.length, 1);
  assert.ok(Number(orders[0].display_number) > 0);
  assert.equal(orders[0].fulfillment_type, "pickup");
  assert.equal(orders[0].payment_method_snapshot, "cash");
  assert.equal(Number(orders[0].total_cents), 2500);
  checks.firstPickupOrderPersisted = true;
  await incoming.first().waitFor({ timeout: 45000 });
  checks.newOrderAppearedOnOpenBoard = true;
  const trackingUrl = customer.url();
  const visitor = await pageFor(browser);
  try {
    const response = await visitor.goto(trackingUrl);
    assert.equal(response?.status(), 404, "A shopper without the tracking session must not see the order");
    assert.equal(await visitor.locator('[aria-label="Progresso do pedido"]').count(), 0);
    checks.trackingRequiresShopperSession = true;
  } finally {
    await visitor.context().close();
  }
  const received = customer.locator('[aria-label="Progresso do pedido"] [aria-current="step"]')
    .getByText("Pedido recebido", { exact: true });
  await received.waitFor();
  await customer.context().setOffline(true);
  try {
    const offlineNavigationError = useWebKit
      ? /WebKit encountered an internal error/
      : /ERR_INTERNET_DISCONNECTED/;
    await assert.rejects(customer.reload({ waitUntil: "domcontentloaded" }), offlineNavigationError);
  } finally {
    await customer.context().setOffline(false);
  }
  await customer.goto(trackingUrl);
  await received.waitFor();
  await customer.reload();
  await received.waitFor();
  assert.equal(customer.url(), trackingUrl);
  const recoveredOrders = await read(admin.from("orders").select("id")
    .eq("organization_id", store.organization_id).eq("store_id", store.id));
  assert.deepEqual(recoveredOrders, [{ id: orders[0].id }]);
  checks.doubleClickAndTrackingReconnect = true;

  const printingScope = { organization_id: store.organization_id, store_id: store.id };
  const printer = await read(admin.from("printers").insert({
    ...printingScope, name: "Impressora descartável", connection_type: "system", status: "offline",
  }).select("id").single());
  const printJob = await read(admin.from("print_jobs").insert({
    ...printingScope, order_id: orders[0].id, printer_id: printer.id, document_type: "kitchen",
    template_key: "kitchen", status: "failed", attempts: 5, failed_at: new Date().toISOString(),
    idempotency_key: `browser-failed-print-${orders[0].id}`, last_error: "Simulated printer failure",
  }).select("id").single());
  await openFixturePage(operator, `/pedidos/${orders[0].id}`);
  const printDetails = operator.getByText("Impressões (1)", { exact: true });
  await waitForOperatorControl(operator, printDetails, "Impressões");
  await printDetails.click();
  await operator.getByText(/Falha ao imprimir\. Verifique o agente/).waitFor();
  await completePickup(operator, customer, store, orders[0]);
  const printState = await read(admin.from("print_jobs").select("status")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("id", printJob.id).single());
  assert.equal(printState.status, "failed");
  checks.orderCompletedWithFailedPrint = true;
  checks.firstPickupOrderCompletedAndTracked = true;
  const scope = { organization_id: store.organization_id, store_id: store.id };
  await read(admin.from("store_delivery_settings").upsert({
    ...scope, enabled: true, fee_mode: "neighborhood", require_neighborhood_match: true,
  }, { onConflict: "store_id" }));
  await read(admin.from("delivery_neighborhoods").insert({
    ...scope, neighborhood_name: "Centro", neighborhood_key: "centro|sao-paulo|sp",
    city: "São Paulo", state: "SP", fee_cents: 700, active: true,
  }));
  await read(admin.from("store_menu_settings").update({ allow_delivery: true })
    .eq("organization_id", store.organization_id).eq("store_id", store.id));
  await read(admin.from("store_operational_settings").upsert({
    ...scope, delivery_operation_level: "manual", payment_completion_policy: "quick_confirmation",
  }, { onConflict: "store_id" }));
  const recipient = await pageFor(browser);
  await openFixturePage(recipient, `/m/${store.slug}`);
  await recipient.getByRole("button", { name: `Adicionar ${productName} ao carrinho` }).click();
  await recipient.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
  await recipient.getByRole("button", { name: /^Entrega/ }).click();
  await recipient.locator('input[name="phone"]').fill("11988888888");
  await recipient.locator('input[name="name"]').fill("Cliente Entrega");
  const district = recipient.getByRole("searchbox", { name: "Buscar bairro atendido" });
  await district.fill("Bairro inexistente");
  await recipient.getByText(/Ainda não entregamos nesse bairro/).waitFor();
  await district.fill("Centro");
  await recipient.getByRole("option", { name: /Centro.*7,00/ }).click();
  await recipient.locator('input[name="street"]').fill("Rua de homologação");
  await recipient.locator('input[name="number"]').fill("42");
  await recipient.locator('input[name="paymentMethod"][value="cash"]').check();
  await recipient.getByRole("button", { name: /Calcular total e revisar/ }).click();
  await recipient.waitForURL(url => url.searchParams.get("erro") === "total_updated");
  const deliveryCheckoutUrl = recipient.url();
  const submitted = recipient.waitForEvent("requestfailed", {
    predicate: request => request.method() === "POST" && request.url() === deliveryCheckoutUrl,
  });
  const relayFinished = Promise.withResolvers();
  const matchesCheckout = url => url.href === deliveryCheckoutUrl;
  let intercepted = false;
  const relayCheckout = async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    if (intercepted) return route.abort("connectionreset");
    intercepted = true;
    try {
      // Forward the native submission from a separate client so the browser
      // retains its cart and does not receive the confirmation cookies.
      const headers = await request.allHeaders();
      delete headers["content-length"];
      if (!headers.cookie) {
        const cookies = await recipient.context().cookies(deliveryCheckoutUrl);
        headers.cookie = cookies.map(({ name, value }) => name + "=" + value).join("; ");
      }
      const response = await fetch(request.url(), {
        method: "POST", headers, body: request.postDataBuffer(), redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      await response.body?.cancel();
      relayFinished.resolve({
        status: response.status,
        actionResponse: response.headers.has("x-action-redirect"),
        forwardedCookies: Boolean(headers.cookie),
      });
    } catch (error) {
      relayFinished.resolve({ error: error.name });
    } finally {
      await route.abort("connectionreset");
    }
  };
  await recipient.route(matchesCheckout, relayCheckout);
  let deadline;
  let relay;
  try {
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Checkout relay did not finish")), 25_000);
    });
    [, relay] = await Promise.race([
      Promise.all([
        recipient.getByRole("button", { name: /Confirmar pedido/ }).click(),
        relayFinished.promise,
        submitted,
      ]),
      timeout,
    ]);
  } finally {
    clearTimeout(deadline);
    await recipient.unroute(matchesCheckout, relayCheckout);
  }
  console.log("CHECKOUT_RELAY", JSON.stringify(relay));
  assert.ok(relay.status >= 200 && relay.status < 400, "Checkout relay must finish successfully");
  const committed = await read(admin.from("orders").select("id")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("fulfillment_type", "delivery").single());
  await recipient.goto(deliveryCheckoutUrl);
  await recipient.getByRole("heading", { name: /Pedido #\d+ recebido/ }).waitFor();
  await recipient.getByRole("button", { name: "Abrir acompanhamento" }).click();
  await recipient.waitForURL(url => url.pathname.endsWith(`/pedido/${committed.id}`));
  checks.lostConfirmationRecoveredSameOrder = true;
  await recipient.waitForURL(`**/m/${store.slug}/pedido/**`);
  const delivery = await read(admin.from("orders").select("id,delivery_fee_cents,total_cents,payment_method_snapshot")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("fulfillment_type", "delivery").single());
  assert.equal(Number(delivery.delivery_fee_cents), 700);
  assert.equal(Number(delivery.total_cents), 3200);
  assert.equal(delivery.payment_method_snapshot, "cash");
  checks.deliveryOrderWithNeighborhoodFee = true;
  const detail = `/pedidos/${delivery.id}`;
  const { advance, orderState } = observeTransitions(operator, store, delivery, "deliveryTransitions");
  for (const [label, field, expected] of [
    ["Aceitar pedido", "order_status", "confirmed"],
    ["Iniciar produção", "production_status", "preparing"],
    ["Marcar pronto", "production_status", "ready"],
    ["Saiu para entrega", "fulfillment_status", "out_for_delivery"],
  ]) {
    await openFixturePage(operator, detail);
    await advance(label, field, expected);
  }
  const step = recipient.locator('[aria-label="Progresso do pedido"] [aria-current="step"]');
  await recipient.reload();
  await step.getByText("Saiu para entrega", { exact: true }).first().waitFor();
  await openFixturePage(operator, detail);
  operator.once("dialog", async dialog => {
    assert.equal(dialog.type(), "confirm");
    assert.match(dialog.message(), /recebeu o pagamento/);
    await dialog.accept();
  });
  await advance("Receber e finalizar", "order_status", "completed");
  assert.deepEqual(await orderState(), {
    order_status: "completed", production_status: "ready", fulfillment_status: "delivered", payment_status: "paid",
  });
  await recipient.reload();
  await step.getByText("Entregue", { exact: true }).first().waitFor();
  await openFixturePage(operator, "/pedidos/historico");
  const deliveredHistory = operator.locator("article").filter({ hasText: "Cliente Entrega" });
  await deliveredHistory.getByText("Finalizado", { exact: true }).waitFor();
  await deliveredHistory.locator(`a[href^="/pedidos/${delivery.id}"]`).waitFor();
  const evidence = "artifacts/browser-homologation";
  await mkdir(evidence, { recursive: true });
  await recipient.screenshot({ path: `${evidence}/commercial-customer-mobile-delivered.png`, fullPage: true });
  await operator.screenshot({ path: `${evidence}/commercial-operator-desktop-history.png`, fullPage: true });
  checks.deliveryCompletedAndTracked = true;
  await read(admin.from("store_payment_methods").upsert(
    ["debit_card", "credit_card", "pix"].map(method => ({ ...scope, method, enabled: true })),
    { onConflict: "store_id,method" },
  ));
  await verifyCardOrderExit(browser, operator, store, "rejected");
  await verifyCardOrderExit(browser, operator, store, "canceled");
  checks.cardOrderExitsTracked = true;
  const cardCustomer = await pageFor(browser);
  const cardName = "Cliente Cartão Pago";
  await placeCardPickup(cardCustomer, store, { name: cardName, phone: "11955555555", method: "debit_card" });
  const paidPickup = await read(admin.from("orders").select("id,payment_method_snapshot,payment_status")
    .eq("organization_id", store.organization_id).eq("store_id", store.id).eq("customer_name_snapshot", cardName).single());
  assert.equal(paidPickup.payment_method_snapshot, "debit_card");
  assert.equal(paidPickup.payment_status, "pending");
  await completePickup(operator, cardCustomer, store, paidPickup, cardName);
  checks.cardPickupCompletedAndPixHiddenWithoutProvider = true;
  await cardCustomer.context().close();
  await verifyReturningCustomer(customer, store, orders[0].id);
  await verifyPriceChangeAtConfirmation(browser, store);
  await verifyPixProviderVisibility(browser, store);
  await verifyRepeatedOptions(browser, store);
  console.log("COMMERCIAL_SIGNUP_OK", JSON.stringify(checks));
}

const layoutWidths = [320, 360, 390, 430, 768, 1024, 1366, 1440, 1920];

async function measureLayout(page, { theme, width, view }) {
  const bounds = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  assert.ok(bounds.content <= bounds.viewport + 1, `${theme}/${width}/${view}: ${JSON.stringify(bounds)}`);
  return { theme, width, view, ...bounds };
}

async function verifyOrderLayout(browser) {
  const { owner, store } = await signupFixture(browser, "essential");
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const customer = await pageFor(browser);
  const customerName = "Cliente da matriz visual";
  const evidence = "artifacts/browser-homologation/order-layout";
  await mkdir(evidence, { recursive: true });
  checks.orderLayouts = [];

  try {
    await read(admin.from("products").insert({
      ...scope, name: productName, price_cents: 2500, active: true, availability: "available",
    }));
    await preparePickup(store);
    await placeCardPickup(customer, store, { name: customerName, phone: "11955558888", method: "cash" });
    const order = await read(admin.from("orders").select("display_number,total_cents,order_status")
      .match(scope).eq("customer_name_snapshot", customerName).single());
    assert.equal(Number(order.total_cents), 2500);
    assert.equal(order.order_status, "pending_confirmation");

    const operator = await owner.context().newPage();
    await owner.close();
    await openFixturePage(operator, "/pedidos");
    const closeGuide = operator.getByRole("button", { name: "Fechar guia", exact: true });
    if (await closeGuide.isVisible()) {
      await closeGuide.click();
      await closeGuide.waitFor({ state: "hidden" });
    }
    const orderViews = operator.getByRole("group", { name: "Visualização dos pedidos" });
    const table = operator.getByRole("table", { name: "Pedidos ativos e próximas ações" });
    const mobileActions = operator.getByRole("button", { name: `Mais ações do pedido ${order.display_number}` });
    const mobileSummary = operator.getByRole("dialog", { name: `Pedido ${order.display_number}` });
    const desktopSummary = operator.getByRole("complementary", { name: `Resumo do pedido ${order.display_number}` });

    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
      for (const width of layoutWidths) {
        await operator.setViewportSize({ width, height: width <= 430 ? 844 : 900 });
        const measure = async view => {
          checks.orderLayouts.push(await measureLayout(operator, { theme, width, view }));
        };

        if (width <= 430) {
          await orderViews.waitFor({ state: "hidden" });
          await mobileActions.click();
          await mobileSummary.getByText(productName, { exact: false }).waitFor();
          await mobileSummary.getByRole("link", { name: "Abrir pedido completo" }).waitFor();
          await measure("resumo móvel");
          await operator.screenshot({ path: `${evidence}/${theme}-${width}-mobile.png` });
          await mobileSummary.getByRole("button", { name: "Fechar", exact: true }).click();
          await mobileSummary.waitFor({ state: "hidden" });
          continue;
        }

        for (const view of ["Fila", "Lista", "Quadro"]) {
          const toggle = orderViews.getByRole("button", { name: view, exact: true });
          await toggle.click();
          await operator.waitForFunction(name =>
            Array.from(document.querySelectorAll('main button[aria-pressed="true"]'))
              .some(button => button.textContent?.trim() === name), view);
          await operator.getByText(customerName, { exact: true }).filter({ visible: true }).first().waitFor();
          if (view === "Lista") {
            await table.waitFor({ state: width > 900 ? "visible" : "hidden" });
          }
          if (view === "Fila") {
            await operator.getByRole("button", { name: "Ver resumo", exact: true }).filter({ visible: true }).first().click();
            await desktopSummary.getByText(productName, { exact: false }).waitFor();
            await desktopSummary.getByText(/R\$\s*25,00/).first().waitFor();
          }
          await measure(view);
          if ([768, 1366].includes(width)) {
            await operator.screenshot({ path: `${evidence}/${theme}-${width}-${view.toLowerCase()}.png` });
          }
          if (view === "Fila") {
            await desktopSummary.getByRole("button", { name: "Fechar", exact: true }).click();
            await desktopSummary.waitFor({ state: "hidden" });
          }
        }
      }
    }

    const current = await read(admin.from("orders").select("display_number,total_cents,order_status")
      .match(scope).eq("customer_name_snapshot", customerName).single());
    assert.deepEqual(current, order);
    console.log("ORDER_LAYOUT_OK", JSON.stringify({ cases: checks.orderLayouts.length }));
  } finally {
    await customer.context().close();
    await owner.context().close();
  }
}

async function verifyMerchantLayout(browser) {
  const { owner, store } = await signupFixture(browser, "management");
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const contactName = "Contato da matriz visual";
  const messageBody = "Esta é uma mensagem fictícia para homologar a leitura da conversa.";
  const evidence = "artifacts/browser-homologation/merchant-layout";
  await mkdir(evidence, { recursive: true });
  checks.merchantLayouts = [];

  try {
    await read(admin.from("products").insert({
      ...scope, name: productName, price_cents: 2500, active: true, availability: "available",
    }));
    await preparePickup(store);
    const contact = await read(admin.from("contacts").insert({
      ...scope, channel: "manual", name: contactName,
    }).select("id").single());
    const conversation = await read(admin.from("conversations").insert({
      ...scope, contact_id: contact.id, channel: "manual", last_message_at: new Date().toISOString(),
    }).select("id").single());
    await read(admin.from("messages").insert({
      ...scope, conversation_id: conversation.id, contact_id: contact.id,
      direction: "inbound", sender_type: "contact", delivery_status: "received", body: messageBody,
    }));
    const inbox = await read(admin.rpc("conversation_inbox_page_internal", {
      p_organization_id: scope.organization_id, p_store_id: scope.store_id,
      p_status: null, p_unread_only: false, p_search: null,
      p_before_activity: null, p_before_id: null, p_limit: 40,
    }));
    assert.ok(inbox.rows.some(row => row.id === conversation.id && row.contact_name === contactName));

    const operator = await owner.context().newPage();
    await owner.close();
    await openFixturePage(operator, "/cardapio/produtos");
    const closeGuide = operator.getByRole("button", { name: "Fechar guia", exact: true });
    if (await closeGuide.isVisible()) {
      await closeGuide.click();
      await closeGuide.waitFor({ state: "hidden" });
    }

    const audit = async (view, theme, verify) => {
      for (const width of layoutWidths) {
        await operator.setViewportSize({ width, height: width <= 430 ? 844 : 900 });
        await verify(width);
        checks.merchantLayouts.push(await measureLayout(operator, { theme, width, view }));
        if ([320, 768, 1366].includes(width)) {
          await operator.screenshot({ animations: "disabled", path: `${evidence}/${theme}-${width}-${view}.png` });
        }
      }
    };

    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      await operator.setViewportSize({ width: 1366, height: 900 });
      await openFixturePage(operator, "/cardapio/produtos");
      await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
      const sidebarLogo = operator.locator('.app-sidebar .brand-row [data-brand="pedeaqui-logo"]').filter({ visible: true });
      const expectedLogo = theme === "dark" ? "/brand/pedeaqui-logo-on-dark.svg" : "/brand/pedeaqui-logo.svg";
      assert.equal(await sidebarLogo.getAttribute("src"), expectedLogo);
      const catalog = operator.getByRole("list", { name: "Produtos do catálogo" });
      const actions = catalog.getByLabel(`Ações do produto ${productName}`);
      await catalog.getByText(productName, { exact: true }).waitFor();
      await actions.click();
      await audit("cardapio", theme, async () => {
        await catalog.getByRole("link", { name: "Editar", exact: true }).waitFor();
        await catalog.getByRole("switch", { name: new RegExp(productName) }).waitFor();
      });

      await operator.setViewportSize({ width: 1366, height: 900 });
      await openFixturePage(operator, "/pdv");
      await operator.getByRole("button", { name: new RegExp(productName) }).first().click();
      const payment = operator.getByRole("group", { name: "Forma de pagamento" });
      await payment.getByRole("button", { name: "Dinheiro", exact: true }).click();
      await operator.getByRole("textbox", { name: "Valor recebido em dinheiro" }).fill("50,00");
      const change = operator.locator("#pdv-bar-change");
      const finalize = operator.getByRole("button", { name: /Finalizar.*25,00/ });
      await audit("pdv", theme, async () => {
        await finalize.waitFor();
        assert.ok(await finalize.isEnabled());
        await finalize.click({ trial: true });
        await operator.getByRole("button", { name: "Abrir assistente do PedeAqui" }).waitFor({ state: "hidden" });
        assert.match(await change.innerText(), /25,00/);
      });

      await openFixturePage(operator, "/conversas");
      const contactLink = operator.locator(`a[href*="conversation=${conversation.id}"]`);
      const contextPanel = operator.getByRole("complementary", { name: "Contexto do atendimento" });
      await contextPanel.waitFor({ state: "hidden" });
      try {
        await waitForOperatorControl(operator, contactLink, "conversa da matriz visual");
        await contactLink.getByText(contactName, { exact: true }).waitFor();
      } catch (error) {
        console.log("INBOX_LAYOUT_STATE", JSON.stringify({
          path: new URL(operator.url()).pathname,
          headings: await operator.getByRole("heading").allTextContents(),
          linksToConversations: await operator.locator('a[href*="conversation="]').count(),
        }));
        throw error;
      }
      await contactLink.click();
      await operator.waitForURL(url => url.searchParams.get("conversation") === conversation.id);
      const timeline = operator.locator('[aria-label="Histórico da conversa"]');
      const text = timeline.getByText(messageBody, { exact: true });
      const conversationHeading = operator.getByRole("heading", { name: "Conversas", exact: true });
      const channelStatus = operator.locator('[aria-label="Estado do atendimento"]');
      await audit("conversas", theme, async width => {
        await text.waitFor();
        const title = await conversationHeading.boundingBox();
        const status = await channelStatus.boundingBox();
        assert.ok(title && status, "Conversation title and channel status are visible");
        assert.ok(
          title.x + title.width <= status.x || title.y + title.height <= status.y
            || status.x + status.width <= title.x || status.y + status.height <= title.y,
          `Conversation title overlaps the channel status at ${width}px`,
        );
        const bounds = await text.evaluate(element => {
          const workspace = element.closest("[data-selected]");
          const workspaceBounds = workspace.getBoundingClientRect();
          const messageBounds = element.getBoundingClientRect();
          return {
            visibleLeft: messageBounds.left >= workspaceBounds.left - 1,
            visibleRight: messageBounds.right <= workspaceBounds.right + 1,
          };
        });
        assert.ok(bounds.visibleLeft && bounds.visibleRight, `Conversation clips the message at ${width}px`);
        const fontSize = await text.evaluate(element => parseFloat(getComputedStyle(element).fontSize));
        assert.ok(fontSize >= 13, `Conversation message was rendered at ${fontSize}px`);
        if (width >= 1440) await contextPanel.waitFor();
      });
    }

    assert.deepEqual(await read(admin.from("orders").select("id").match(scope)), []);
    assert.equal((await read(admin.from("messages").select("id").match(scope))).length, 1);
    console.log("MERCHANT_LAYOUT_OK", JSON.stringify({ cases: checks.merchantLayouts.length }));
  } finally {
    await owner.context().close();
  }
}

async function verifyProductionDeliveryLayout(browser) {
  const { owner, store } = await signupFixture(browser, "management");
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const customer = await pageFor(browser);
  const operator = await owner.context().newPage();
  await owner.close();
  const meal = "Espetinho de frango com acompanhamentos da homologação";
  const evidence = "artifacts/browser-homologation/production-delivery";
  await mkdir(evidence, { recursive: true });
  checks.productionDeliveryLayouts = [];
  try {
    await preparePickup(store);
    await read(admin.from("products").insert({
      ...scope, name: meal, price_cents: 2500, active: true, availability: "available",
    }));
    await read(admin.from("store_delivery_settings").upsert({
      ...scope, enabled: true, fee_mode: "neighborhood", require_neighborhood_match: true,
    }, { onConflict: "store_id" }));
    await read(admin.from("delivery_neighborhoods").insert({
      ...scope, neighborhood_name: "Centro", neighborhood_key: "centro|sao-paulo|sp",
      city: "São Paulo", state: "SP", fee_cents: 700, active: true,
    }));
    await read(admin.from("store_menu_settings").update({ allow_delivery: true }).match(scope));

    await openFixturePage(customer, `/m/${store.slug}`);
    await customer.getByRole("button", { name: `Adicionar ${meal} ao carrinho` }).click();
    await customer.getByRole("link", { name: /Carrinho:.*Finalizar pedido/ }).click();
    await customer.getByRole("button", { name: /^Entrega/ }).click();
    await customer.locator('input[name="phone"]').fill("11988884444");
    await customer.locator('input[name="name"]').fill("Cliente de Produção e Entregas");
    await customer.getByRole("searchbox", { name: "Buscar bairro atendido" }).fill("Centro");
    await customer.getByRole("option", { name: /Centro.*7,00/ }).click();
    await customer.locator('input[name="street"]').fill("Rua fictícia da matriz");
    await customer.locator('input[name="number"]').fill("10");
    await customer.locator('input[name="paymentMethod"][value="cash"]').check();
    await customer.getByRole("button", { name: /Calcular total e revisar/ }).click();
    await customer.getByRole("button", { name: /Confirmar pedido.*32,00/ }).click();
    await customer.waitForURL(`**/m/${store.slug}/pedido/**`);
    const order = await read(admin.from("orders").select("id").match(scope).eq("fulfillment_type", "delivery").single());
    await openFixturePage(operator, "/dashboard");
    await waitForOperatorControl(operator, operator.getByRole("heading", { name: "Início", exact: true, level: 1 }), "Início");
    const completed = operator.locator("article").filter({ has: operator.getByText("Pedidos concluídos", { exact: true }) });
    await completed.getByText("1 em andamento agora", { exact: true }).waitFor();
    assert.equal(await completed.locator("strong").textContent(), "0");
    const attention = operator.getByRole("region", { name: "Ações sugeridas" });
    await attention.getByRole("link", { name: "Ver pedidos" }).waitFor();
    const attentionMetric = operator.locator("article").filter({ has: operator.getByText("Ações sugeridas", { exact: true }) });
    assert.equal(Number(await attentionMetric.locator("strong").textContent()), await attention.getByRole("link").count());
    checks.dashboardCounts = { openOrderSeparatedFromCompleted: true, actionCountMatchesPanel: true };
    console.log("DASHBOARD_COUNTS_OK", JSON.stringify(checks.dashboardCounts));
    await openFixturePage(operator, `/pedidos/${order.id}`);
    const closeGuide = operator.getByRole("button", { name: "Fechar guia", exact: true });
    if (await closeGuide.isVisible()) {
      await closeGuide.click();
      await closeGuide.waitFor({ state: "hidden" });
    }
    const { advance, orderState } = observeTransitions(operator, store, order, "productionDeliveryLayoutStates");
    await advance("Aceitar pedido", "order_status", "confirmed");
    await openFixturePage(operator, "/producao");
    await advance("Iniciar preparo", "production_status", "preparing");

    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      for (const [view, route, label] of [
        ["producao", "/producao", meal],
        ["entregas", "/entregas", "Aguardando preparo"],
      ]) {
        await openFixturePage(operator, route);
        await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
        for (const width of [320, 768, 1366]) {
          await operator.setViewportSize({ width, height: 900 });
          const card = operator.locator("article").filter({ hasText: "Cliente de Produção e Entregas" });
          await waitForOperatorControl(operator, card.getByText(label, { exact: view === "producao" }), label);
          if (view === "producao") {
            await card.getByRole("button", { name: "Marcar como pronto" }).click({ trial: true });
          } else {
            const preparation = operator.getByRole("region", { name: "Em preparação" });
            await preparation.getByText("Cliente de Produção e Entregas", { exact: false }).waitFor();
            await card.getByText("Pronta para expedição", { exact: false }).waitFor({ state: "hidden" });
          }
          checks.productionDeliveryLayouts.push(await measureLayout(operator, { theme, width, view }));
          await operator.screenshot({ animations: "disabled", path: `${evidence}/${theme}-${width}-${view}.png` });
        }
      }
    }
    await openFixturePage(operator, "/producao");
    await advance("Marcar como pronto", "production_status", "ready");
    await openFixturePage(operator, "/entregas");
    const dispatch = operator.getByRole("region", { name: "Aguardando expedição" });
    await waitForOperatorControl(operator, dispatch.getByText("Pronta para expedição", { exact: false }), "Pronta para expedição");
    assert.equal((await orderState()).fulfillment_status, "pending");
    await read(admin.from("orders").update({
      created_at: new Date(Date.now() - 32 * 60_000).toISOString(),
    }).match(scope).eq("id", order.id));
    const financeAccounts = await read(admin.from("financial_accounts").insert([
      { ...scope, name: "Conta de caixa do teste", account_type: "cash" },
      { ...scope, name: "Conta bancária do teste", account_type: "bank" },
    ]).select("id,account_type"));
    const cashId = financeAccounts.find(account => account.account_type === "cash").id;
    const bankId = financeAccounts.find(account => account.account_type === "bank").id;
    const timestamp = new Date();
    const occurred_at = timestamp.toISOString();
    const { timezone } = await read(admin.from("stores").select("timezone").eq("id", store.id).single());
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(timestamp);
    const localDate = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const reportDay = `${localDate.year}-${localDate.month}-${localDate.day}`;
    const transfer_group_id = randomUUID();
    const ledger = [
      { account_id: cashId, transaction_type: "manual_adjustment", direction: "in", amount_cents: 5025, effect_sign: 1 },
      { account_id: cashId, transaction_type: "manual_adjustment", direction: "out", amount_cents: 2025, effect_sign: 1 },
      { account_id: bankId, transaction_type: "manual_adjustment", direction: "out", amount_cents: 350, effect_sign: -1 },
      { account_id: cashId, transaction_type: "transfer", direction: "out", amount_cents: 1500, effect_sign: 1, transfer_group_id },
      { account_id: bankId, transaction_type: "transfer", direction: "in", amount_cents: 1500, effect_sign: 1, transfer_group_id },
    ];
    await read(admin.from("financial_transactions").insert(ledger.map((item, index) => ({
      ...scope, ...item, occurred_at, idempotency_key: `finance-layout-${unique}-${index}`,
    }))));
    const report = await read(admin.rpc("financial_report_internal", {
      p_store_id: store.id, p_from: reportDay, p_to: reportDay,
    }));
    const day = report.cashflow.daily.find(item => item.day === reportDay);
    assert.ok(day, "Daily finance report omitted the fixture day");
    assert.deepEqual([Number(day.inflow_cents), Number(day.outflow_cents), Number(day.net_cents)], [5375, 2025, 3350]);

    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      for (const [view, path] of [["movimento", "/movimento"], ["financeiro", "/financeiro"]]) {
        await openFixturePage(operator, path);
        await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
        for (const width of [320, 768, 1366]) {
          await operator.setViewportSize({ width, height: 900 });
          if (view === "movimento") {
            const queue = operator.getByRole("region", { name: "Próximas ações" });
            const card = queue.locator("article").filter({ hasText: "Cliente de Produção e Entregas" });
            await waitForOperatorControl(operator, card.getByText("Urgente", { exact: true }), "Urgente");
            assert.equal(await card.getByText(/^P[0-3]$/).count(), 0);
            await operator.getByRole("group", { name: "Filtrar por equipe" })
              .getByRole("button", { name: "Tudo", pressed: true }).waitFor();
          } else {
            await waitForOperatorControl(operator, operator.getByText("Datas no horário da unidade"), "Período financeiro");
            const from = await operator.getByLabel("De", { exact: true }).inputValue();
            const to = await operator.getByLabel("Até", { exact: true }).inputValue();
            assert.match(from, /^\d{4}-\d{2}-\d{2}$/);
            assert.match(to, /^\d{4}-\d{2}-\d{2}$/);
            const toggle = operator.getByText("Ver valores por dia", { exact: true });
            if (!(await toggle.evaluate(element => element.parentElement.open))) await toggle.press("Enter");
            const table = operator.getByRole("table", { name: "Valores realizados por dia" });
            await table.getByRole("cell", { name: "R$ 53,75", exact: true }).waitFor();
            await table.getByRole("cell", { name: "R$ 20,25", exact: true }).waitFor();
            await table.getByRole("cell", { name: "R$ 33,50", exact: true }).waitFor();
          }
          await measureLayout(operator, { theme, width, view });
          await operator.screenshot({ animations: "disabled", path: `${evidence}/${theme}-${width}-${view}.png` });
        }
      }
    }
    checks.movementAndFinanceLayout = true;
    console.log("FINANCE_DAILY_CASHFLOW_OK");
    console.log("PRODUCTION_DELIVERY_LAYOUT_OK", JSON.stringify({
      cases: checks.productionDeliveryLayouts.length,
      deliveryReadyOnlyAfterProduction: true,
    }));
  } finally {
    await customer.context().close();
    await owner.context().close();
  }
}

async function verifyCashDining(browser) {
  const { owner, store } = await signupFixture(browser, "management");
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const operator = await owner.context().newPage();
  await owner.close();
  try {
    const cashRegister = await read(admin.from("cash_registers").insert({
      ...scope, code: "test", name: "Caixa fictício",
    }).select("id").single());
    const tables = await read(admin.from("tables").insert([
      { ...scope, code: "free", name: "Mesa livre", status: "available" },
      { ...scope, code: "reserved", name: "Mesa reservada", status: "reserved" },
      { ...scope, code: "cleaning", name: "Mesa em limpeza", status: "cleaning" },
      { ...scope, code: "settling", name: "Mesa com conta", status: "occupied" },
    ]).select("id,code,status"));
    const openedAt = new Date(Date.now() - (26 * 60 + 16) * 60_000).toISOString();
    await read(admin.from("tabs").insert({
      ...scope, table_id: tables.find(table => table.code === "settling").id,
      display_number: 1, status: "settling", opened_at: openedAt, settling_at: new Date().toISOString(),
    }));
    await operator.setViewportSize({ width: 320, height: 844 });
    await openFixturePage(operator, "/caixa");
    const closeGuide = operator.getByRole("button", { name: "Fechar guia", exact: true });
    if (await closeGuide.isVisible()) {
      await closeGuide.click();
      await closeGuide.waitFor({ state: "hidden" });
    }
    const openCash = operator.getByRole("button", { name: "Abrir caixa", exact: true });
    await waitForOperatorControl(operator, openCash, "Abrir caixa");
    const registerSelect = operator.locator('select[name="cashRegisterId"]');
    await registerSelect.selectOption(cashRegister.id);
    await operator.getByLabel("SALDO INICIAL").fill("50,00");
    const openResult = operator.waitForURL(url => url.pathname === "/caixa"
      && (url.searchParams.has("ok") || url.searchParams.has("error")));
    try {
      await Promise.all([openResult, openCash.press("Enter")]);
    } catch (error) {
      console.log("CASH_OPEN_STATE", JSON.stringify({
        matchesCashPage: new URL(operator.url()).pathname === "/caixa",
        registerSelected: await registerSelect.inputValue().catch(() => null) === cashRegister.id,
        alerts: await operator.getByRole("alert").allTextContents(),
      }));
      throw error;
    }
    const openError = new URL(operator.url()).searchParams.get("error");
    assert.equal(openError, null, openError ?? undefined);
    await waitForOperatorControl(operator, operator.getByRole("heading", { name: "Fechar e conferir" }), "Fechar e conferir");
    const shift = () => read(admin.from("cash_sessions").select("status,counted_cash_cents,difference_cents")
      .match(scope).eq("cash_register_id", cashRegister.id).single());
    assert.equal((await shift()).status, "open");
    await operator.getByLabel("Dinheiro contado").fill("50,00");
    const close = operator.getByRole("button", { name: "Conferir e fechar turno", exact: true });
    await waitForOperatorControl(operator, close.and(operator.locator("button:enabled")), "Conferir e fechar turno");
    await close.press("Enter");
    const dialog = operator.getByRole("dialog", { name: "Conferir e fechar turno?" });
    await dialog.getByRole("button", { name: "Voltar", exact: true }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal((await shift()).status, "open");
    await close.press("Enter");
    await dialog.getByRole("button", { name: "Confirmar fechamento" }).press("Enter");
    await operator.getByRole("heading", { name: "Abrir turno", exact: true }).waitFor();
    assert.deepEqual(await shift(), { status: "closed", counted_cash_cents: 5000, difference_cents: 0 });

    const evidence = "artifacts/browser-homologation/cash-dining";
    await mkdir(evidence, { recursive: true });
    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      await openFixturePage(operator, "/salao");
      await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
      const summary = operator.locator('[aria-label="Resumo do salão"]');
      await summary.getByText("1 livre", { exact: true }).waitFor();
      await summary.getByText("0 em atendimento", { exact: true }).waitFor();
      await summary.getByText("1 aguardando fechamento", { exact: true }).waitFor();
      const settlement = operator.getByRole("link", { name: /Mesa com conta/ });
      await settlement.getByText("Conta solicitada").waitFor();
      await settlement.getByText(/^1 d 2 h/).waitFor();
      for (const width of [320, 768, 1366]) {
        await operator.setViewportSize({ width, height: 900 });
        await measureLayout(operator, { theme, width, view: "salao" });
        await operator.screenshot({ animations: "disabled", path: `${evidence}/${theme}-${width}-salao.png` });
      }
    }
    assert.deepEqual(await read(admin.from("tables").select("id,code,status").match(scope).order("code")),
      tables.toSorted((a, b) => a.code.localeCompare(b.code)));
    checks.cashDining = { cashClosureByKeyboard: true, cancelKeepsShiftOpen: true, diningCountsAndElapsedTime: true };
    console.log("CASH_DINING_OK", JSON.stringify(checks.cashDining));
  } finally {
    await owner.context().close();
  }
}

async function verifyMerchantOperationsForms(browser) {
  const { owner, store } = await signupFixture(browser, "management");
  const scope = { organization_id: store.organization_id, store_id: store.id };
  const operator = await owner.context().newPage();
  await owner.close();
  const product = "Farinha da homologação";
  const supplier = "Fornecedor da homologação";
  const client = "Ágata de Teste";
  const evidence = "artifacts/browser-homologation/merchant-operations-forms";
  await mkdir(evidence, { recursive: true });
  try {
    await operator.setViewportSize({ width: 320, height: 844 });
    await openFixturePage(operator, "/estoque");
    const closeGuide = operator.getByRole("button", { name: "Fechar guia", exact: true });
    if (await closeGuide.isVisible()) {
      await closeGuide.click();
      await closeGuide.waitFor({ state: "hidden" });
    }
    const newItem = operator.getByText("Novo insumo", { exact: true });
    await waitForOperatorControl(operator, newItem, "Novo insumo");
    const itemName = operator.getByLabel("Nome do insumo");
    await itemName.waitFor({ state: "hidden" });
    await newItem.press("Enter");
    await itemName.fill(product);
    const minimum = operator.getByLabel("ESTOQUE MÍNIMO", { exact: true });
    const createItem = operator.getByRole("button", { name: "Criar insumo", exact: true });
    await minimum.fill("um");
    await createItem.press("Enter");
    await operator.getByRole("alert").filter({ hasText: "Quantidade inválida" }).waitFor();
    assert.equal(await itemName.inputValue(), product);
    assert.equal(await minimum.inputValue(), "um");
    await minimum.fill("1");
    await createItem.press("Enter");
    await operator.getByRole("status").filter({ hasText: "Insumo criado." }).waitFor();
    const item = await read(admin.from("inventory_items").select("id").eq("organization_id", store.organization_id).eq("name", product).single());

    await openFixturePage(operator, "/fornecedores");
    const newSupplier = operator.getByText("Novo fornecedor", { exact: true });
    await waitForOperatorControl(operator, newSupplier, "Novo fornecedor");
    const supplierName = operator.getByLabel("Nome do fornecedor");
    await supplierName.waitFor({ state: "hidden" });
    await newSupplier.press("Enter");
    await supplierName.fill(supplier);
    await operator.getByRole("button", { name: "Criar fornecedor", exact: true }).press("Enter");
    await operator.getByRole("status").filter({ hasText: "Fornecedor criado e habilitado" }).waitFor();
    const supplierCard = operator.locator("article").filter({ hasText: supplier });
    await supplierCard.getByText("Adicionar ou atualizar item", { exact: true }).press("Enter");
    await supplierCard.getByRole("combobox", { name: /^Insumo/ }).selectOption(item.id);
    await supplierCard.getByLabel("Unidade de compra", { exact: true }).fill("Caixa");
    await supplierCard.getByLabel("Unidades-base por embalagem", { exact: true }).fill("4");
    await supplierCard.getByLabel("Custo por embalagem (R$)", { exact: true }).fill("20,00");
    await supplierCard.getByRole("button", { name: "Salvar item do catálogo", exact: true }).press("Enter");
    await operator.getByRole("status").filter({ hasText: "Item do fornecedor salvo." }).waitFor();

    for (const theme of ["light", "dark"]) {
      await operator.emulateMedia({ colorScheme: theme });
      await openFixturePage(operator, "/compras");
      await operator.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
      await waitForOperatorControl(operator, operator.getByLabel(`Quantidade de ${product}`), "Quantidade de compra");
      for (const width of [320, 768, 1366]) {
        await operator.setViewportSize({ width, height: 900 });
        await measureLayout(operator, { theme, width, view: "compras" });
        await operator.getByRole("button", { name: "Criar pedido de compra" }).click({ trial: true });
        await operator.screenshot({ animations: "disabled", path: `${evidence}/${theme}-${width}-compras.png` });
      }
    }
    const quantity = operator.getByLabel(`Quantidade de ${product}`);
    const cost = operator.getByLabel(`Custo de ${product}`);
    const createPurchase = operator.getByRole("button", { name: "Criar pedido de compra" });
    await quantity.fill("2");
    await cost.fill("vinte");
    await createPurchase.press("Enter");
    await operator.getByRole("alert").filter({ hasText: "Informe um valor em reais" }).waitFor();
    assert.equal(await quantity.inputValue(), "2");
    assert.equal(await cost.inputValue(), "vinte");
    await cost.fill("20,00");
    await createPurchase.press("Enter");
    await operator.getByRole("status").filter({ hasText: "Pedido de compra criado em rascunho." }).waitFor();
    const order = await read(admin.from("purchase_orders").select("status").match(scope).single());
    assert.equal(order.status, "draft");

    await openFixturePage(operator, "/clientes");
    await operator.getByText("Cadastrar cliente manualmente", { exact: true }).press("Enter");
    await operator.getByRole("textbox", { name: /^Nome(?:\s+Obrigatório)?$/ }).fill(client);
    await operator.getByLabel("Telefone", { exact: true }).fill("11955556789");
    await operator.getByRole("button", { name: "Cadastrar cliente", exact: true }).press("Enter");
    const row = operator.getByRole("link", { name: new RegExp(client) });
    await row.waitFor();
    await row.getByText("ÁD", { exact: true }).waitFor();
    checks.inventoryProcurement = { inventoryCreated: true, supplierCatalogLinked: true, purchaseDraftCreated: true, customerNameAndInitials: true };
    console.log("MERCHANT_OPERATIONS_FORMS_OK", JSON.stringify(checks.inventoryProcurement));
  } finally {
    await owner.context().close();
  }
}

const browser = await (useWebKit ? webkit : chromium).launch();
const verifyPlans = process.argv.includes("--plans");
const verifyRealtime = process.argv.includes("--realtime");
const verifyPromotions = process.argv.includes("--promotions");
const verifyOrders = process.argv.includes("--order-layout");
const verifyMerchants = process.argv.includes("--merchant-layout");
const verifyProductionDelivery = process.argv.includes("--production-delivery-layout");
const verifyCashAndDining = process.argv.includes("--cash-dining");
const verifyMerchantForms = process.argv.includes("--merchant-operations-forms");
try {
  if (verifyPlans) {
    const marketing = await pageFor(browser);
    try {
      await openFixturePage(marketing, "/planos");
      const card = key => marketing.locator("article").filter({
        has: marketing.locator(`a[href*="plan=${key}"]`),
      });
      await card("essential").getByText("Pedidos", { exact: true }).waitFor();
      assert.equal(await card("essential").getByText("Estoque", { exact: true }).count(), 0);
      const professional = card("professional");
      await professional.getByText("Entregas", { exact: true }).waitFor();
      await professional.getByText("Produção", { exact: true }).waitFor();
      await professional.locator("summary").press("Enter");
      await professional.getByText("Vasilhames (revendas de gás)", { exact: true }).waitFor();
      assert.equal(await professional.getByText("Domínios personalizados", { exact: true }).count(), 0);
      await card("management").getByText("Financeiro", { exact: true }).waitFor();
      checks.publicPlanModulesMatchPublishedPlans = true;
      console.log("PUBLIC_PLAN_MODULES_OK");
    } finally {
      await marketing.context().close();
    }
    checks.planEntitlements = {};
    for (const [businessType, plans] of Object.entries(expectedPlans)) {
      const segmentResults = {};
      checks.planEntitlements[businessType] = segmentResults;
      for (const [planKey, expectedModules] of Object.entries(plans)) {
        segmentResults[planKey] = await verifyPlanEntitlements(browser, businessType, planKey, expectedModules);
      }
    }
    console.log("COMMERCIAL_PLAN_SIGNUP_OK", JSON.stringify(checks.planEntitlements));
    checks.planChangedDuringSignup = await verifyPlanEntitlements(browser, "restaurant", "essential", coreModules, "management");
    console.log("COMMERCIAL_SIGNUP_PLAN_CHANGE_OK", JSON.stringify({ from: "management", to: "essential", enabled: checks.planChangedDuringSignup }));
  } else if (verifyPromotions) {
    const { owner, store } = await prepareOrderFixture(browser);
    await owner.context().close();
    await verifyScheduledPromotion(browser, store);
    console.log("COMMERCIAL_PROMOTION_OK", JSON.stringify(checks));
  } else if (verifyOrders) {
    await verifyOrderLayout(browser);
  } else if (verifyMerchants) {
    await verifyMerchantLayout(browser);
  } else if (verifyProductionDelivery) {
    await verifyProductionDeliveryLayout(browser);
  } else if (verifyCashAndDining) {
    await verifyCashDining(browser);
  } else if (verifyMerchantForms) {
    await verifyMerchantOperationsForms(browser);
  } else {
    await verifyOrderJourney(browser, { verifyRealtime });
  }
} finally {
  await browser.close();
  await mkdir("artifacts/browser-homologation", { recursive: true });
  const scenario = verifyMerchantForms ? "merchant-operations-forms" : verifyCashAndDining ? "cash-dining" : verifyProductionDelivery ? "production-delivery-layout" : verifyMerchants ? "merchant-layout" : verifyOrders ? "order-layout"
    : verifyPlans ? "commercial-plan-signup" : verifyPromotions ? "commercial-promotion" : verifyRealtime ? "commercial-realtime" : "commercial-signup";
  const evidenceName = scenario + (useWebKit ? "-webkit" : "") + ".json";
  await writeFile(`artifacts/browser-homologation/${evidenceName}`, JSON.stringify(checks, null, 2) + "\n");
}
