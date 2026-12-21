import { classifyNonCommercialContact } from "@/server/conversations/whatsapp-non-commercial";
import { botPreopenOpeningTime } from "@/server/conversations/bot-preopen-window";
import { isPreventiveHandoffEnabled, requestPreventiveHandoff } from "@/server/conversations/whatsapp-preventive-handoff";
import "server-only";
import { loadEventClosure } from "@/server/pdv/events/event-closure";
import { eventClosureMessage } from "@/server/menu/store-operational-status-core";

import { createAdminClient } from "@/lib/supabase/admin";
import {
  appendWhatsAppBotMenu,
  buildCustomerBenefitsMessage,
  buildOrderLookupMessage,
  buildWhatsAppBotMenu,
  phonesBelongToSameCustomer,
  isGrowthBenefitIntent,
  resolveWhatsAppBotIntent,
  priceProductQueryFromInput,
  TRACKING_CODE_PROMPT,
  TRACKING_NOT_FOUND_MESSAGE,
  trackingCodeFromInput,
  type WhatsAppBotStep,
} from "@/server/conversations/bot-menu";
import { isWhatsAppNonActionableAcknowledgement } from "@/server/conversations/whatsapp-non-actionable";
import { loadCustomerBenefits } from "@/server/growth/customer-benefits";
import { recordGrowthOperationalEvent } from "@/server/growth/growth-observability";
import { visibleWorkflowStage } from "@/server/conversations/order-workflow-visibility";
import { buildPublicMenuUrl, renderGreetingTemplate } from "@/server/conversations/greeting";
import type { WhatsAppBotMenuMode } from "@/server/conversations/greeting";
import { buildOrderTrackingUrl } from "@/server/conversations/order-notification-model";
import { WhatsAppCloudProvider, resolveWhatsAppAccessToken, safeWhatsAppFailureCode, safeWhatsAppFailureMessage } from "@/server/conversations/provider";
import { recordFailure } from "@/server/observability/failure";
import type { LegacyIntelligenceObserver } from "@/server/conversations/legacy-intelligence-observation";
import type { UnifiedRouterTool } from "@/server/intelligence/unified-router";
import { createIntelligenceContext } from "@/server/intelligence/context";
import { IntelligenceCatalogAdapter, type CatalogSearchResult } from "@/server/intelligence/catalog-adapter";
import { catalogAvailabilityQuery } from "@/server/conversations/whatsapp-service-recovery";
import { normalizeBotInput } from "@/server/conversations/bot-menu";
import { isExplicitHumanAttentionRequest } from "@/server/conversations/human-attention-policy";

type IngestResult = {
  conversation_id?: string;
  message_id?: string;
  message_created?: boolean;
  conversation_created?: boolean;
};

type ClaimedOutbound = {
  claimed?: boolean;
  message_id?: string;
  delivery_status?: string;
  reason?: string;
};

type BotContext = {
  requestId: string;
  conversation: { id: string; organization_id: string; store_id: string; contact_id: string };
  settings: { whatsapp_phone_number_id: string; access_token_secret_ref: string };
  recipient: string;
};

type StoreHour = {
  weekday: number;
  opens_at: string;
  closes_at: string;
  closes_next_day: boolean;
};

const weekdayLabels = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const paymentLabels: Record<string, string> = {
  pix: "Pix",
  credit_card: "cartão de crédito",
  debit_card: "cartão de débito",
  cash: "dinheiro",
};

function shortTime(value: string) {
  return value.slice(0, 5);
}

function money(cents: number | null | undefined) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(cents ?? 0) / 100);
}

function buildHoursMessage(hours: StoreHour[]) {
  if (hours.length === 0) return "Os horários ainda não estão cadastrados no PedeAqui. Digite 3 para confirmar com a equipe do restaurante.";
  const rows = hours.map((hour) => {
    const day = weekdayLabels[hour.weekday] ?? `dia ${hour.weekday}`;
    const nextDay = hour.closes_next_day ? " do dia seguinte" : "";
    return `${day}: ${shortTime(hour.opens_at)} às ${shortTime(hour.closes_at)}${nextDay}`;
  });
  return `Horários de atendimento:\n${rows.join("\n")}\n\nPara voltar às opções, digite menu.`;
}

function buildPaymentMessage(methods: string[], customMethods: string[]) {
  const labels = [...methods.map((method) => paymentLabels[method] ?? method), ...customMethods];
  if (labels.length === 0) return "As formas de pagamento ainda não foram cadastradas no PedeAqui. Digite 3 para confirmar com a equipe do restaurante.";
  return `Formas de pagamento aceitas: ${labels.join(", ")}.\n\nPara voltar às opções, digite menu.`;
}

function buildDeliveryMessage(input: {
  enabled: boolean;
  feeMode: string | null;
  defaultFeeCents: number | null;
  freeDeliveryOverCents: number | null;
  minMinutes: number | null;
  maxMinutes: number | null;
  requireNeighborhoodMatch: boolean;
  menuUrl: string;
}) {
  if (!input.enabled) return "No momento, a entrega não está habilitada para esta loja. Você pode verificar as opções disponíveis no cardápio ou digitar 3 para falar com a equipe.";
  const parts = ["Sim, fazemos entrega."];
  if (input.feeMode === "neighborhood" || input.requireNeighborhoodMatch) {
    parts.push("A taxa depende do bairro/endereço e é calculada no cardápio antes de finalizar o pedido.");
  } else if (input.defaultFeeCents !== null) {
    parts.push(`Taxa padrão: ${money(input.defaultFeeCents)}.`);
  }
  if (input.freeDeliveryOverCents !== null) parts.push(`Frete grátis em pedidos a partir de ${money(input.freeDeliveryOverCents)}.`);
  if (input.minMinutes !== null && input.maxMinutes !== null) parts.push(`Previsão de entrega: ${input.minMinutes} a ${input.maxMinutes} minutos.`);
  parts.push(`Confira seu endereço e a taxa exata aqui: ${input.menuUrl}`);
  return `${parts.join(" ")}\n\nPara voltar às opções, digite menu.`;
}

function buildCatalogPriceMessage(query: string, items: CatalogSearchResult[], menuUrl: string) {
  if (!items.length) {
    return `Não encontrei um item disponível correspondente a “${query}” no cardápio agora. Você pode conferir as opções atualizadas aqui: ${menuUrl}`;
  }
  const lines = items.slice(0, 5).map((item) => {
    const price = money(item.effectivePriceCents);
    const promotion = item.effectivePriceCents < item.regularPriceCents
      ? ` (antes ${money(item.regularPriceCents)})`
      : "";
    return `• ${item.name}: ${price}${promotion}`;
  });
  return items.length === 1
    ? `O valor atual é:\n${lines[0]}\n\nPreço consultado no cardápio da loja. Para ver detalhes: ${menuUrl}`
    : `Encontrei estas opções para “${query}”:\n${lines.join("\n")}\n\nPreços atuais do cardápio. Para ver todos os detalhes: ${menuUrl}`;
}

function legacyToolForIntent(intent: ReturnType<typeof resolveWhatsAppBotIntent>): UnifiedRouterTool {
  if (intent === "handoff" || intent === "benefit_handoff") return "human_handoff";
  if (isGrowthBenefitIntent(intent)) return "growth_benefits";
  if (intent === "menu_link" || intent === "price") return "catalog";
  if (intent === "track_start" || intent === "track_code") return "order_tracking";
  if (intent === "order_start") return "whatsapp_order";
  if (intent === "unknown") return "fallback";
  return "conversation_info";
}

async function sendBotText(
  context: BotContext,
  body: string,
  clientMessageId: string,
  replyButton?: { id: string; title: string },
) {
  const admin = createAdminClient();
  const { data: claim, error: claimError } = await admin.rpc("conversation_claim_bot_outbound_internal", {
    p_conversation_id: context.conversation.id,
    p_body: body,
    p_client_message_id: clientMessageId,
  });
  if (claimError) throw claimError;
  const claimed = claim as ClaimedOutbound | null;
  if (!claimed?.claimed || !claimed.message_id) return "duplicate" as const;

  try {
    const provider = new WhatsAppCloudProvider(resolveWhatsAppAccessToken(context.settings.access_token_secret_ref));
    let sent;
    if (replyButton) {
      try {
        sent = await provider.sendReplyButton({
          phoneNumberId: context.settings.whatsapp_phone_number_id,
          recipient: context.recipient,
          body,
          buttonId: replyButton.id,
          buttonTitle: replyButton.title,
        });
      } catch (error) {
        recordFailure("whatsapp.bot.interactive_fallback", error, {
          requestId: context.requestId,
          organizationId: context.conversation.organization_id,
          storeId: context.conversation.store_id,
        });
        sent = await provider.sendText({
          phoneNumberId: context.settings.whatsapp_phone_number_id,
          recipient: context.recipient,
          body,
        });
      }
    } else {
      sent = await provider.sendText({
        phoneNumberId: context.settings.whatsapp_phone_number_id,
        recipient: context.recipient,
        body,
      });
    }
    const { error } = await admin.rpc("conversation_mark_outbound_result_internal", {
      p_message_id: claimed.message_id,
      p_external_message_id: sent.externalMessageId,
      p_status: "sent",
      p_error_code: null,
      p_error_message: null,
    });
    if (error) throw error;
    return "sent" as const;
  } catch (error) {
    recordFailure("whatsapp.bot.send_failed", error, {
      requestId: context.requestId,
      organizationId: context.conversation.organization_id,
      storeId: context.conversation.store_id,
    });
    await admin.rpc("conversation_mark_outbound_result_internal", {
      p_message_id: claimed.message_id,
      p_external_message_id: null,
      p_status: "failed",
      p_error_code: safeWhatsAppFailureCode(error),
      p_error_message: safeWhatsAppFailureMessage(error),
    });
    await admin.rpc("conversation_transition_internal", {
      p_conversation_id: context.conversation.id,
      p_target_state: "waiting_agent",
      p_assigned_user_id: null,
      p_reason: "Falha no envio automático pelo provedor do WhatsApp",
      p_actor_user_id: null,
      p_source: "bot",
    });
    return "failed" as const;
  }
}

async function updateBotSession(conversationId: string, step: WhatsAppBotStep, messageId: string) {
  const admin = createAdminClient();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const { error } = await admin.rpc("automation_session_upsert_internal", {
    p_conversation_id: conversationId,
    p_step: step,
    p_context: { channel: "whatsapp_menu", version: 2 },
    p_last_input_message_id: messageId,
    p_expires_at: expiresAt,
  });
  if (error) throw error;
}

export class ConversationGreetingService {
  static async afterInbound(result: unknown, requestId: string, observe?: LegacyIntelligenceObserver) {
    const ingest = result && typeof result === "object" ? result as IngestResult : null;
    if (!ingest?.conversation_id || !ingest.message_id) return;
    if (ingest.message_created === false) return;

    const admin = createAdminClient();
    const { data: conversation, error: conversationError } = await admin.from("conversations")
      .select("id, organization_id, store_id, contact_id, channel, status")
      .eq("id", ingest.conversation_id)
      .maybeSingle();
    if (conversationError) throw conversationError;
    if (!conversation || conversation.channel !== "whatsapp") return;
    if (conversation.status !== "bot") return;

    const [{ data: settings, error: settingsError }, { data: contact, error: contactError }, { data: store, error: storeError }, { data: menuSettings, error: menuError }, { data: inbound, error: inboundError }, { data: session, error: sessionError }] = await Promise.all([
      admin.from("store_conversation_settings")
        .select("whatsapp_enabled, whatsapp_phone_number_id, access_token_secret_ref, default_bot_enabled, whatsapp_orders_enabled, greeting_enabled, greeting_template, greeting_fallback_message, bot_menu_mode, bot_display_name, handoff_message, unknown_intent_message, bot_preopen_minutes")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .maybeSingle(),
      admin.from("contacts")
        .select("external_id, phone_normalized, customer_id")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("id", conversation.contact_id)
        .maybeSingle(),
      admin.from("stores")
        .select("name, slug, status, timezone, business_type, street, number, complement, district, city, state")
        .eq("organization_id", conversation.organization_id)
        .eq("id", conversation.store_id)
        .maybeSingle(),
      admin.from("store_menu_settings")
        .select("active")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .maybeSingle(),
      admin.from("messages")
        .select("body, content_type, created_at")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("conversation_id", conversation.id)
        .eq("id", ingest.message_id)
        .maybeSingle(),
      admin.from("automation_sessions")
        .select("step, state, expires_at")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("conversation_id", conversation.id)
        .maybeSingle(),
    ]);
    if (settingsError) throw settingsError;
    if (contactError) throw contactError;
    if (storeError) throw storeError;
    if (menuError) throw menuError;
    if (inboundError) throw inboundError;
    if (sessionError) throw sessionError;

    if (!settings?.default_bot_enabled) {
      await admin.rpc("conversation_transition_internal", {
        p_conversation_id: conversation.id,
        p_target_state: "waiting_agent",
        p_assigned_user_id: null,
        p_reason: "Bot desabilitado nesta unidade",
        p_actor_user_id: null,
        p_source: "bot",
      });
      observe?.({ intent: "unknown", tool: "fallback" });
      return;
    }
    if (!settings.whatsapp_enabled || !settings.whatsapp_phone_number_id || !settings.access_token_secret_ref || !contact?.external_id) {
      await admin.rpc("conversation_transition_internal", {
        p_conversation_id: conversation.id,
        p_target_state: "waiting_agent",
        p_assigned_user_id: null,
        p_reason: "WhatsApp sem conexão pronta para resposta automática",
        p_actor_user_id: null,
        p_source: "bot",
      });
      observe?.({ intent: "unknown", tool: "fallback" });
      return;
    }

    const canUseMenu = Boolean(store?.slug && store.status === "active" && (menuSettings?.active ?? true));
    const botContext: BotContext = {
      requestId,
      conversation,
      settings: {
        whatsapp_phone_number_id: settings.whatsapp_phone_number_id,
        access_token_secret_ref: settings.access_token_secret_ref,
      },
      recipient: contact.external_id,
    };

    if (!inbound || (inbound.content_type !== "text" && inbound.content_type !== "interactive")) {
      observe?.({ intent: "unknown", tool: "fallback" });
      return;
    }
    const nonCommercial = classifyNonCommercialContact(inbound.body, { activeSession: Boolean(session?.state === "active" && (!session.expires_at || Date.parse(session.expires_at) > Date.now())) });
    if (nonCommercial && isPreventiveHandoffEnabled(conversation.organization_id, conversation.store_id)) {
      await requestPreventiveHandoff({
        organizationId: conversation.organization_id,
        storeId: conversation.store_id,
        conversationId: conversation.id,
        messageId: ingest.message_id,
        reason: nonCommercial,
      }, (name, args) => admin.rpc(name, args));
      observe?.({ intent: nonCommercial, tool: "human_handoff" });
      return;
    }

    if (isWhatsAppNonActionableAcknowledgement(inbound.body)) {
      observe?.({ intent: "acknowledgement", tool: "conversation_info" });
      return;
    }

    const activeStep: WhatsAppBotStep = session?.state === "active"
      && (!session.expires_at || Date.parse(session.expires_at) > Date.now())
      && session.step === "awaiting_tracking_code"
      ? "awaiting_tracking_code"
      : "menu";
    let intent = resolveWhatsAppBotIntent(inbound.body, activeStep, { allowWhatsAppOrders: Boolean(settings.whatsapp_orders_enabled) });
    if (isExplicitHumanAttentionRequest(inbound.body) && normalizeBotInput(inbound.body) !== "3") intent = "handoff";
    if (intent === "unknown" && settings.unknown_intent_message?.trim()) {
      // Bound the lookup and scope it to this store/conversation. A second unresolved
      // request after a recent fallback belongs to the team, not another menu loop.
      const { data: recentReplies, error: repliesError } = await admin.from("messages")
        .select("body")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("conversation_id", conversation.id)
        .eq("direction", "outbound")
        .eq("sender_type", "bot")
        .gte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString())
        .order("created_at", { ascending: false })
        .limit(5);
      if (repliesError) throw repliesError;
      if (recentReplies?.some((reply) => reply.body?.startsWith(settings.unknown_intent_message.trim()))) intent = "handoff";
    }
    observe?.({ intent, tool: legacyToolForIntent(intent) });

    if (!canUseMenu || !store?.name || !store.slug) {
      await sendBotText(botContext, settings.greeting_fallback_message, `auto:fallback:${ingest.message_id}`);
      await admin.rpc("conversation_transition_internal", {
        p_conversation_id: conversation.id,
        p_target_state: "waiting_agent",
        p_assigned_user_id: null,
        p_reason: "Cardápio indisponível para saudação automática",
        p_actor_user_id: null,
        p_source: "bot",
      });
      observe?.({ intent: "unknown", tool: "fallback" });
      return;
    }

    const appUrl = process.env.APP_URL;
    if (!appUrl) {
      recordFailure("whatsapp.bot.app_url_missing", new Error("APP_URL não configurada"), { requestId, organizationId: conversation.organization_id, storeId: conversation.store_id });
      await sendBotText(botContext, settings.greeting_fallback_message, `auto:fallback:${ingest.message_id}`);
      await admin.rpc("conversation_transition_internal", {
        p_conversation_id: conversation.id,
        p_target_state: "waiting_agent",
        p_assigned_user_id: null,
        p_reason: "Endereço público indisponível para automação do WhatsApp",
        p_actor_user_id: null,
        p_source: "bot",
      });
      observe?.({ intent: "unknown", tool: "fallback" });
      return;
    }

    const menuUrl = buildPublicMenuUrl(appUrl, store.slug);
    if (["menu", "menu_link", "hours", "order_start", "unknown"].includes(intent)) {
      const eventClosure = await loadEventClosure(conversation.organization_id, conversation.store_id);
      if (eventClosure) {
        await sendBotText(botContext, `${eventClosureMessage(eventClosure, store.timezone || "America/Sao_Paulo")} Você pode consultar um pedido existente ou falar com a equipe.`, `auto:event-closed:${ingest.message_id}`);
        return;
      }
    }
    // Pre-opening is a reply-only WhatsApp period. A customer can see the menu
    // before checkout opens, without changing regular greeting/order settings.
    if (Number(settings.bot_preopen_minutes ?? 0) > 0
      && store.status === "active"
      && store.timezone
      && (intent === "menu" || intent === "menu_link" || intent === "unknown")) {
      const { data: earlyHours, error: earlyHoursError } = await admin.from("store_hours")
        .select("weekday, opens_at, active")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("active", true);
      if (earlyHoursError) throw earlyHoursError;
      const clock = new Date();
      const preopen = {
        timezone: store.timezone,
        hours: earlyHours ?? [],
        minutes: Number(settings.bot_preopen_minutes),
      };
      const opening = botPreopenOpeningTime({ ...preopen, now: clock });
      const received = new Date(inbound.created_at);
      if (opening
        && Number.isFinite(received.getTime())
        && received.getTime() <= clock.getTime()
        && clock.getTime() - received.getTime() <= 5 * 60 * 1000
        && botPreopenOpeningTime({ ...preopen, now: received }) === opening) {
        const reply = `Olá! 👋 Bem-vindo à ${store.name}! 🍕\n\nConfira nosso cardápio: ${menuUrl}\n\n🕖 Abrimos às ${opening}! Você já pode conferir nossas opções. Faça seu pedido após as 19 hrs 😊`;
        const sent = await sendBotText(botContext, reply, `auto:preopen:${ingest.message_id}`);
        if (sent === "sent") await updateBotSession(conversation.id, "menu", ingest.message_id);
        return;
      }
    }
    const menuMode = (settings.bot_menu_mode ?? "menu_first") as WhatsAppBotMenuMode;
    if (settings.greeting_enabled) {
      if (intent === "menu" || intent === "unknown") {
      let greetingBody: string;
      try {
        const rendered = renderGreetingTemplate(settings.greeting_template, store.name, menuUrl);
        const presentation = settings.bot_display_name
          ? `${rendered}\nEu sou ${settings.bot_display_name.trim()}, o atendimento virtual por aqui.`
          : rendered;
        greetingBody = menuMode === "menu_first"
          ? appendWhatsAppBotMenu(presentation, Boolean(settings.whatsapp_orders_enabled))
          : menuMode === "interactive" && settings.greeting_template.includes("{link}")
            ? presentation
            : `${presentation}\n\nSe quiser ver as opções, digite menu.`;
      } catch (error) {
        recordFailure("whatsapp.greeting.render_failed", error, { requestId, organizationId: conversation.organization_id, storeId: conversation.store_id });
        await sendBotText(botContext, settings.greeting_fallback_message, `auto:fallback:${ingest.message_id}`);
        await admin.rpc("conversation_transition_internal", {
          p_conversation_id: conversation.id,
          p_target_state: "waiting_agent",
          p_assigned_user_id: null,
          p_reason: "Mensagem inicial inválida para automação do WhatsApp",
          p_actor_user_id: null,
          p_source: "bot",
        });
        observe?.({ intent: "unknown", tool: "fallback" });
        return;
      }

      const greetingResult = await sendBotText(
        botContext,
        greetingBody,
        `auto:greeting:${conversation.id}`,
        menuMode === "interactive" ? { id: "bot_menu_open", title: "Ver opções" } : undefined,
      );
      if (greetingResult !== "duplicate") {
        if (greetingResult === "sent") await updateBotSession(conversation.id, "menu", ingest.message_id);
        observe?.({ intent: "menu", tool: "conversation_info" });
        return;
      }
      }
    }

    const responseKey = `auto:menu:${ingest.message_id}`;

    if (intent === "location") {
      const address = [store.street, store.number, store.complement, store.district, store.city, store.state].filter(Boolean).join(", ");
      await sendBotText(botContext, address
        ? `Localização cadastrada de ${store.name}: ${address}.\n\nCardápio: ${menuUrl}`
        : `O endereço desta loja ainda não está cadastrado. Escreva “falar com atendente” para confirmar com a equipe.\n\nCardápio: ${menuUrl}`, responseKey);
      return;
    }

    if (intent === "handoff" || intent === "benefit_handoff") {
      await sendBotText(botContext, settings.handoff_message, responseKey);
      if (intent === "benefit_handoff" || isExplicitHumanAttentionRequest(inbound.body)) {
        await admin.rpc("conversation_request_human_attention_internal", {
          p_conversation_id: conversation.id,
          p_reason_code: intent === "benefit_handoff" ? "benefit_handoff" : "explicit_handoff",
          p_reason: intent === "benefit_handoff" ? "Cliente contestou saldo ou benefício no WhatsApp" : "Cliente solicitou atendimento humano pelo menu do WhatsApp",
          p_source: "bot",
        });
      } else {
        await admin.rpc("conversation_transition_internal", {
          p_conversation_id: conversation.id,
          p_target_state: "waiting_agent",
          p_assigned_user_id: null,
          p_reason: "Robô não compreendeu a solicitação; revisão pela equipe",
          p_actor_user_id: null,
          p_source: "bot",
        });
      }
      await recordGrowthOperationalEvent({
        organizationId: conversation.organization_id,
        storeId: conversation.store_id,
        eventType: "bot.intent",
        outcome: "success",
        reasonCode: intent === "benefit_handoff" ? "benefit_handoff" : "handoff",
        source: "whatsapp_bot",
        conversationId: conversation.id,
        counts: { handoff: 1 },
        requestId,
      });
      return;
    }

    if (isGrowthBenefitIntent(intent)) {
      const benefits = await loadCustomerBenefits({
        organizationId: conversation.organization_id,
        storeId: conversation.store_id,
        customerId: contact.customer_id,
        contactId: conversation.contact_id,
        timeZone: store.timezone || "America/Sao_Paulo",
        channel: "whatsapp",
      });
      await sendBotText(botContext, buildCustomerBenefitsMessage(intent, benefits, menuUrl), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "menu_link") {
      await sendBotText(botContext, `Aqui está o cardápio de ${store.name}: ${menuUrl}\n\nPara voltar às opções, digite menu.`, responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "price") {
      const query = priceProductQueryFromInput(inbound.body) ?? catalogAvailabilityQuery(normalizeBotInput(inbound.body));
      if (!query) {
        await sendBotText(botContext, `Me diga qual produto você quer consultar, por exemplo: “quanto custa o pastel?”\n\nCardápio: ${menuUrl}`, responseKey);
        await updateBotSession(conversation.id, "menu", ingest.message_id);
        return;
      }
      const intelligenceContext = createIntelligenceContext({
        requestId,
        correlationId: requestId,
        organizationId: conversation.organization_id,
        storeId: conversation.store_id,
        channel: "whatsapp",
        businessType: store.business_type ?? "restaurant",
        actor: { type: "customer", userId: null },
        audience: "customer",
        conversation: { id: conversation.id, mode: "bot" },
        identity: {
          source: "whatsapp_contact",
          trust: contact.customer_id ? "verified" : "weak",
          contactId: conversation.contact_id,
          customerId: contact.customer_id ?? null,
        },
        activeReferences: { cartId: null, orderId: null },
        external: { provider: "meta_cloud", accountId: null },
        authority: { resolved: false, key: null },
        capabilities: { resolved: false, revision: null },
      });
      const catalog = new IntelligenceCatalogAdapter(intelligenceContext, store.slug);
      const items = await catalog.search(query, { limit: 5 });
      await sendBotText(botContext, buildCatalogPriceMessage(query, items, menuUrl), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "hours") {
      const { data: hours, error: hoursError } = await admin.from("store_hours")
        .select("weekday, opens_at, closes_at, closes_next_day")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .eq("active", true)
        .order("weekday")
        .order("sort_order");
      if (hoursError) throw hoursError;
      await sendBotText(botContext, buildHoursMessage((hours ?? []) as StoreHour[]), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "payment") {
      const [{ data: methods, error: methodsError }, { data: customMethods, error: customMethodsError }] = await Promise.all([
        admin.from("store_payment_methods")
          .select("method")
          .eq("organization_id", conversation.organization_id)
          .eq("store_id", conversation.store_id)
          .eq("enabled", true)
          .order("sort_order"),
        admin.from("store_custom_payment_methods")
          .select("name")
          .eq("organization_id", conversation.organization_id)
          .eq("store_id", conversation.store_id)
          .eq("enabled", true)
          .is("archived_at", null)
          .order("sort_order"),
      ]);
      if (methodsError) throw methodsError;
      if (customMethodsError) throw customMethodsError;
      await sendBotText(botContext, buildPaymentMessage((methods ?? []).map((item) => item.method), (customMethods ?? []).map((item) => item.name)), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "delivery") {
      const { data: delivery, error: deliveryError } = await admin.from("store_delivery_settings")
        .select("enabled, fee_mode, default_fee_cents, free_delivery_over_cents, estimated_min_minutes, estimated_max_minutes, require_neighborhood_match")
        .eq("organization_id", conversation.organization_id)
        .eq("store_id", conversation.store_id)
        .maybeSingle();
      if (deliveryError) throw deliveryError;
      await sendBotText(botContext, buildDeliveryMessage({
        enabled: Boolean(delivery?.enabled),
        feeMode: delivery?.fee_mode ?? null,
        defaultFeeCents: delivery?.default_fee_cents ?? null,
        freeDeliveryOverCents: delivery?.free_delivery_over_cents ?? null,
        minMinutes: delivery?.estimated_min_minutes ?? null,
        maxMinutes: delivery?.estimated_max_minutes ?? null,
        requireNeighborhoodMatch: Boolean(delivery?.require_neighborhood_match),
        menuUrl,
      }), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    if (intent === "track_start") {
      await sendBotText(botContext, TRACKING_CODE_PROMPT, responseKey);
      await updateBotSession(conversation.id, "awaiting_tracking_code", ingest.message_id);
      return;
    }

    if (intent === "track_code") {
      const displayNumber = trackingCodeFromInput(inbound?.body);
      const { data: order, error: orderError } = displayNumber === null
        ? { data: null, error: null }
        : await admin.from("orders")
          .select("id, display_number, customer_phone_snapshot, fulfillment_type, order_status, production_status, fulfillment_status")
          .eq("organization_id", conversation.organization_id)
          .eq("store_id", conversation.store_id)
          .eq("display_number", displayNumber)
          .maybeSingle();
      if (orderError) throw orderError;

      if (!order || !phonesBelongToSameCustomer(contact.phone_normalized ?? contact.external_id, order.customer_phone_snapshot)) {
        await sendBotText(botContext, TRACKING_NOT_FOUND_MESSAGE, responseKey);
        await updateBotSession(conversation.id, "awaiting_tracking_code", ingest.message_id);
        return;
      }

      const [{ data: trackingContext, error: trackingError }, { data: workflowSettings, error: workflowError }] = await Promise.all([
        admin.from("order_notification_contexts")
          .select("tracking_access_token")
          .eq("organization_id", conversation.organization_id)
          .eq("store_id", conversation.store_id)
          .eq("order_id", order.id)
          .maybeSingle(),
        admin.from("store_operational_settings")
          .select("orders_workflow_mode, orders_custom_workflow")
          .eq("organization_id", conversation.organization_id)
          .eq("store_id", conversation.store_id)
          .maybeSingle(),
      ]);
      if (trackingError) throw trackingError;
      if (workflowError) throw workflowError;
      const trackingUrl = trackingContext?.tracking_access_token
        ? buildOrderTrackingUrl(appUrl, store.slug, order.id, trackingContext.tracking_access_token)
        : null;
      await sendBotText(botContext, buildOrderLookupMessage({
        displayNumber: Number(order.display_number),
        orderStatus: order.order_status,
        productionStatus: order.production_status,
        fulfillmentStatus: order.fulfillment_status,
        visibleStage: visibleWorkflowStage({
          fulfillmentType: order.fulfillment_type,
          orderStatus: order.order_status,
          productionStatus: order.production_status,
          fulfillmentStatus: order.fulfillment_status,
        }, workflowSettings ?? {}),
        trackingUrl,
      }), responseKey);
      await updateBotSession(conversation.id, "menu", ingest.message_id);
      return;
    }

    const menu = buildWhatsAppBotMenu(store.name, Boolean(settings.whatsapp_orders_enabled), settings.bot_display_name);
    await sendBotText(botContext, intent === "menu" ? menu : `${settings.unknown_intent_message}\n\n${menu}`, responseKey);
    if (intent === "unknown") {
      await recordGrowthOperationalEvent({
        organizationId: conversation.organization_id,
        storeId: conversation.store_id,
        eventType: "bot.intent",
        outcome: "blocked",
        reasonCode: "unknown_intent",
        source: "whatsapp_bot",
        conversationId: conversation.id,
        counts: { unknown: 1 },
        requestId,
      });
    }
    await updateBotSession(conversation.id, "menu", ingest.message_id);
  }
}
