import type { WorkflowStage } from "@/features/orders/workflow-config";
import type { CustomerBenefits, CustomerCouponBenefit } from "@/server/growth/customer-benefits";
import { normalizeGenericInformalPortuguese } from "@/server/conversations/generic-language-normalization";
import { normalizeComparablePhone } from "@/server/conversations/order-recipient-policy";
import { projectOrderNotification, projectOrderTrackingState } from "@/server/conversations/order-tracking-projection";
import { isExplicitMenuNavigation } from "@/server/conversations/whatsapp-navigation";
import { isExplicitNewOrderRequest, isNaturalTrackingQuestion, resolveNaturalPixSpeech } from "@/server/conversations/whatsapp-contextual-language";
import { asksStoreLocation, catalogAvailabilityQuery, needsWhatsAppServiceRecovery } from "@/server/conversations/whatsapp-service-recovery";

export type WhatsAppBotStep = "menu" | "awaiting_tracking_code";
export type WhatsAppBotIntent = "menu" | "menu_link" | "track_start" | "track_code" | "handoff" | "benefit_handoff" | "hours" | "payment" | "delivery" | "price" | "location" | "order_start" | "benefits" | "cashback" | "points" | "coupons" | "promotions" | "unknown";

const menuWords = new Set([
  "menu",
  "inicio",
  "iniciar",
  "oi",
  "oii",
  "ola",
  "oie",
  "oi tudo bem",
  "ola tudo bem",
  "bom dia",
  "boa tarde",
  "boa noite",
  "tudo bem",
  "ver opcoes",
  "bot_menu_open",
]);
const menuLinkWords = new Set([
  "1",
  "cardapio",
  "ver cardapio",
  "abrir cardapio",
  "manda o cardapio",
  "me manda o cardapio",
  "quero ver o cardapio",
  "tem cardapio",
  "link do cardapio",
]);
const trackingWords = new Set([
  "2",
  "acompanhar",
  "acompanhar pedido",
  "meu pedido",
  "onde esta meu pedido",
  "como esta meu pedido",
  "status do pedido",
  "meu pedido ja saiu",
]);
const handoffWords = new Set([
  "3",
  "atendente",
  "humano",
  "falar com restaurante",
  "falar com o restaurante",
  "falar com atendente",
  "falar com uma pessoa",
  "quero falar com alguem",
  "me chama um atendente",
  "preciso falar com alguem",
  "ajuda",
]);
const hoursWords = new Set([
  "4",
  "horario",
  "horarios",
  "funcionamento",
  "abre",
  "fecha",
  "aberto",
  "aberta",
  "que horas abre",
  "que horas fecha",
  "esta aberto",
  "esta aberta",
  "voces estao abertos",
  "voces estao abertas",
]);
const paymentWords = new Set([
  "5",
  "pagamento",
  "pagamentos",
  "formas de pagamento",
  "pagar",
  "cartao",
  "pix",
  "dinheiro",
  "credito",
  "debito",
  "ticket",
  "alelo",
  "vr",
  "vale refeicao",
  "aceita pix",
  "aceita cartao",
  "aceita dinheiro",
  "como posso pagar",
]);
const deliveryWords = new Set([
  "6",
  "entrega",
  "delivery",
  "taxa",
  "taxa de entrega",
  "frete",
  "bairro",
  "entregam",
  "voces entregam",
  "tem entrega",
  "quanto e a entrega",
  "quanto custa a entrega",
  "quanto tempo demora",
  "tempo de entrega",
  "entrega aqui",
]);
const orderStartWords = new Set([
  "7",
  "fazer pedido",
  "quero pedir",
  "pedido pelo whatsapp",
  "pedir pelo whatsapp",
  "montar pedido",
  "quero fazer um pedido",
  "quero fazer pedido",
  "quero fazer outro pedido",
  "posso pedir por aqui",
  "poderia pedir aqui",
  "quero comprar",
]);

const priceQuestionPattern = /\b(?:quanto|preco|precos|valor|valores|custa|custam)\b/;

export function priceProductQueryFromInput(value: string | null | undefined) {
  const normalized = semanticBotInput(normalizeBotInput(value));
  if (!normalized || !priceQuestionPattern.test(normalized)) return null;
  const query = normalized
    .replace(/\b(?:quanto|qual|quais|preco|precos|valor|valores|custa|custam|ta|esta|ficam?|sai|por quanto|quanto e|quanto fica)\b/g, " ")
    .replace(/\b(?:o|a|os|as|um|uma|do|da|dos|das|de|por|cada)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return query.length >= 2 ? query : null;
}
const benefitHandoffWords = new Set(["saldo errado", "saldo esta errado", "cashback errado", "cashback esta errado", "pontos errados", "pontos estao errados", "cupom nao funciona", "cupom nao funcionou", "nao aceitou meu cupom", "contestar saldo"]);
const cashbackWords = new Set(["cashback", "meu cashback", "tenho cashback", "saldo de cashback", "quanto tenho de cashback"]);
const pointsWords = new Set(["pontos", "meus pontos", "quantos pontos tenho", "tenho pontos", "saldo de pontos"]);
const couponWords = new Set(["cupom", "cupons", "tem cupom para mim", "tenho cupom", "cupom de desconto", "codigo de desconto"]);
const promotionWords = new Set(["promocao", "promocoes", "qual promocao esta ativa", "tem promocao", "oferta", "ofertas"]);
const benefitWords = new Set(["beneficio", "beneficios", "meus beneficios", "tenho desconto", "tem desconto para mim", "qual desconto eu tenho"]);

export function normalizeBotInput(value: string | null | undefined) {
  return normalizeGenericInformalPortuguese(value)
    .replace(/[!?.,;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function containsAny(value: string, words: Set<string>) {
  if (words.has(value)) return true;
  return [...words].some((word) => word !== "ajuda" && word.length > 3 && value.includes(word));
}

function semanticBotInput(value: string) {
  let semantic = value;
  const prefixes = /^(?:oi|oii|ola|oie|bom dia|boa tarde|boa noite|entao|me ajuda)\s+/;
  while (prefixes.test(semantic)) semantic = semantic.replace(prefixes, "").trim();
  return semantic.replace(/\s+por favor$/, "").trim();
}

function hasExplicitTrackingContext(value: string) {
  return /\b(?:pedido|codigo)\b/.test(value);
}

export function trackingCodeFromInput(value: string | null | undefined) {
  const normalized = normalizeBotInput(value).replace(/^#/, "").trim();
  if (/^\d{1,12}$/.test(normalized)) return Number(normalized);
  if (!hasExplicitTrackingContext(normalized)) return null;
  const matches = [...normalized.matchAll(/\b\d{1,12}\b/g)].map((match) => match[0]);
  return matches.length === 1 ? Number(matches[0]) : null;
}

export function resolveWhatsAppBotIntent(value: string | null | undefined, step: WhatsAppBotStep, options: { allowWhatsAppOrders?: boolean } = {}): WhatsAppBotIntent {
  const normalized = semanticBotInput(normalizeBotInput(value));
  const trackingCode = trackingCodeFromInput(normalized);
  if (needsWhatsAppServiceRecovery(normalized)) return "handoff";
  if (isExplicitMenuNavigation(normalized)) return "menu";
  if (isExplicitNewOrderRequest(normalized) && !containsAny(normalized, handoffWords) && !containsAny(normalized, menuLinkWords)) {
    return options.allowWhatsAppOrders === false ? "menu_link" : "order_start";
  }
  if (step === "awaiting_tracking_code" && trackingCode !== null) return "track_code";
  if (step === "menu" && trackingCode !== null && hasExplicitTrackingContext(normalized)) return "track_code";
  if (step === "awaiting_tracking_code" && ["menu", "inicio", "iniciar", "ver opcoes", "bot_menu_open"].includes(normalized)) return "menu";
  if (step === "awaiting_tracking_code" && menuWords.has(normalized)) return "track_start";
  if (menuWords.has(normalized)) return "menu";
  if (asksStoreLocation(normalized)) return "location";
  // A request for the menu can also say “quero pedir”; the explicit catalog request wins.
  if (containsAny(normalized, handoffWords)) return "handoff";
  if (containsAny(normalized, menuLinkWords)) return "menu_link";
  if (/\b(?:quero|queria|me ve)\s+(?:uma?\s+)?(?:caixa\s+(?:de|com)\s+)?\d+\s+(?:salgado|salgados)\b/.test(normalized)) return options.allowWhatsAppOrders === false ? "menu_link" : "order_start";
  if (containsAny(normalized, orderStartWords)) return options.allowWhatsAppOrders === false ? "menu_link" : "order_start";
  if (containsAny(normalized, benefitHandoffWords)) return "benefit_handoff";
  if (containsAny(normalized, cashbackWords)) return "cashback";
  if (containsAny(normalized, pointsWords)) return "points";
  if (containsAny(normalized, couponWords)) return "coupons";
  if (containsAny(normalized, promotionWords)) return "promotions";
  if (containsAny(normalized, benefitWords)) return "benefits";
  if (containsAny(normalized, menuLinkWords)) return "menu_link";
  if (normalized === "pedido" || containsAny(normalized, trackingWords) || isNaturalTrackingQuestion(normalized)) return "track_start";
  if (containsAny(normalized, handoffWords)) return "handoff";
  if (containsAny(normalized, hoursWords)) return "hours";
  if (containsAny(normalized, paymentWords) || resolveNaturalPixSpeech(normalized)) return "payment";
  if (containsAny(normalized, deliveryWords)) return "delivery";
  if (priceProductQueryFromInput(normalized)) return "price";
  if (catalogAvailabilityQuery(normalized)) return "price";
  return "unknown";
}

export function isGrowthBenefitIntent(intent: WhatsAppBotIntent): intent is "benefits" | "cashback" | "points" | "coupons" | "promotions" {
  return ["benefits", "cashback", "points", "coupons", "promotions"].includes(intent);
}

function money(cents: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

function couponLine(coupon: CustomerCouponBenefit) {
  const discount = coupon.discount_type === "fixed"
    ? money(Number(coupon.fixed_discount_cents ?? 0))
    : `${Number(coupon.percentage_bps ?? 0) / 100}%${coupon.max_discount_cents ? ` (até ${money(coupon.max_discount_cents)})` : ""}`;
  const minimum = coupon.minimum_order_cents > 0 ? ` em pedidos a partir de ${money(coupon.minimum_order_cents)}` : "";
  const validity = coupon.valid_until ? `, válido até ${new Date(coupon.valid_until).toLocaleDateString("pt-BR", { timeZone: "UTC" })}` : "";
  return `${coupon.code} — ${discount}${minimum}${validity}`;
}

export function buildCustomerBenefitsMessage(intent: WhatsAppBotIntent, benefits: CustomerBenefits, menuUrl: string) {
  const promotions = benefits.promotions.length > 0
    ? `Ofertas ativas no cardápio:\n${benefits.promotions.map((promotion) => `${promotion.productName} por ${money(promotion.promotionalPriceCents)}${promotion.label ? ` — ${promotion.label}` : ""}`).join("\n")}`
    : "Não encontrei promoção de produto ativa agora.";
  if (intent === "promotions") return `${promotions}\nConfira os detalhes no cardápio: ${menuUrl}`;
  if (!benefits.identified) return `Ainda não consegui vincular este WhatsApp a um cliente desta loja com segurança. Você pode conferir seus dados no checkout: ${menuUrl}\nSe acredita que já deveria ter um benefício, escreva “falar com atendente”.`;
  if (!benefits.available) return `O programa de benefícios não está ativo nesta loja no momento. Confira as ofertas atuais no cardápio: ${menuUrl}`;

  const cashback = benefits.cashbackEnabled
    ? `Cashback disponível: ${money(benefits.cashbackBalanceCents)}.`
    : "Cashback não está ativo nesta loja.";
  const pointsValue = benefits.loyaltyBalancePoints * benefits.loyaltyRedeemCentsPerPoint;
  const points = benefits.loyaltyEnabled
    ? `Pontos disponíveis: ${benefits.loyaltyBalancePoints}${pointsValue > 0 ? ` (equivalem a até ${money(pointsValue)})` : ""}.`
    : "Pontos não estão ativos nesta loja.";
  const coupons = benefits.coupons.length > 0
    ? `Cupons disponíveis agora:\n${benefits.coupons.slice(0, 5).map(couponLine).join("\n")}`
    : "Não encontrei cupom elegível para você agora.";
  const checkout = `A aplicação final depende dos itens e do total do pedido. Confira e aplique com segurança no checkout: ${menuUrl}`;

  if (intent === "cashback") return `${cashback}\n${checkout}`;
  if (intent === "points") return `${points}\n${checkout}`;
  if (intent === "coupons") return `${coupons}\n${checkout}`;
  return `${cashback}\n${points}\n${coupons}\n${promotions}\n\n${checkout}`;
}

function orderMenuLine(includeWhatsAppOrders: boolean) {
  return includeWhatsAppOrders ? "\n7 — Fazer pedido pelo WhatsApp" : "";
}

function menuOptions(includeWhatsAppOrders: boolean) {
  return `1 — Ver cardápio\n2 — Acompanhar pedido\n3 — Falar com o restaurante\n4 — Horários\n5 — Formas de pagamento\n6 — Entrega e taxa${orderMenuLine(includeWhatsAppOrders)}`;
}

export function appendWhatsAppBotMenu(introduction: string, includeWhatsAppOrders = false) {
  return `${introduction.trim()}\n\nSe quiser, pode me dizer com suas palavras o que precisa 😊\nOu escolha uma opção:\n${menuOptions(includeWhatsAppOrders)}`;
}

export function buildWhatsAppBotMenu(storeName: string, includeWhatsAppOrders = false, botName?: string | null) {
  const identity = botName?.trim() ? ` Eu sou ${botName.trim()}, o atendimento virtual.` : "";
  return `Oi! 😊 Estou por aqui para ajudar com ${storeName.trim()}.${identity}\nVocê pode escrever normalmente o que precisa ou escolher uma opção:\n\n${menuOptions(includeWhatsAppOrders)}`;
}

export function phonesBelongToSameCustomer(left: string | null | undefined, right: string | null | undefined) {
  const first = normalizeComparablePhone(left);
  const second = normalizeComparablePhone(right);
  return Boolean(first && second && first === second);
}

function inferredTrackingFulfillmentType(fulfillmentStatus: string, visibleStage?: WorkflowStage | null) {
  if (["awaiting_pickup", "picked_up_by_customer", "served"].includes(fulfillmentStatus) || visibleStage === "awaiting_pickup") {
    return "pickup";
  }
  return "delivery";
}

export function buildOrderLookupMessage(input: {
  displayNumber: number;
  orderStatus: string;
  productionStatus: string;
  fulfillmentStatus: string;
  trackingUrl?: string | null;
  visibleStage?: WorkflowStage | null;
}) {
  const fulfillmentType = inferredTrackingFulfillmentType(input.fulfillmentStatus, input.visibleStage);
  const baseProjection = projectOrderTrackingState({
    fulfillmentType,
    orderStatus: input.orderStatus,
    productionStatus: input.productionStatus,
    fulfillmentStatus: input.fulfillmentStatus,
  });
  const projection = input.visibleStage === "new" && baseProjection.workflowStage !== "new" && !baseProjection.terminal
    ? projectOrderNotification(input.orderStatus === "confirmed" ? "order_confirmed" : "order_received")
    : baseProjection;
  const nextAction = projection.nextAction ? `\n${projection.nextAction}` : "";
  const link = input.trackingUrl ? `\nAcompanhe os detalhes com segurança: ${input.trackingUrl}` : "";
  return `Achei seu pedido #${input.displayNumber} 😊\nEtapa atual: ${projection.statusText}.${nextAction}${link}`;
}

export const TRACKING_CODE_PROMPT = "Claro! Me manda o número do seu pedido que aparece na confirmação 😊 Pode enviar só o número, por exemplo: 42. Se quiser voltar, é só escrever menu.";
export const TRACKING_NOT_FOUND_MESSAGE = "Hmm, não encontrei esse pedido ligado ao seu número neste restaurante. Confira o código e tente de novo. Se preferir, escreva \"falar com atendente\" que eu chamo a equipe para você.";
