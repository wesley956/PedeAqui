import "server-only";

import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { PERMISSIONS } from "@/server/access/permissions";
import { ModuleAccessService } from "@/server/modules/module-access-service";
import { AuditService } from "@/server/audit/audit-service";
import {
  WhatsAppCoexistenceObservability,
  type WhatsAppCoexistenceObservabilitySnapshot,
} from "@/server/conversations/coexistence-observability";
import {
  subscriptionNeedsAction,
  type MetaSubscriptionStatus,
} from "@/server/conversations/coexistence-observability-model";
import { DEFAULT_WHATSAPP_GREETING, DEFAULT_WHATSAPP_GREETING_FALLBACK, DEFAULT_WHATSAPP_HANDOFF_MESSAGE, DEFAULT_WHATSAPP_UNKNOWN_MESSAGE, validateBotDisplayName, validateBotReplyMessage, validateGreetingFallback, validateGreetingTemplate, WHATSAPP_BOT_MENU_MODES } from "@/server/conversations/greeting";
import { WHATSAPP_AUTOMATION_PRESETS } from "@/server/conversations/order-notification-model";
import { ORDER_NOTIFICATION_TYPES, validateOrderNotificationTextTemplate } from "@/server/conversations/order-notification-template";
import { WhatsAppCloudProvider, WhatsAppProviderError, resolveWhatsAppAccessToken, resolveWhatsAppAppSecret, resolveWhatsAppGraphVersion } from "@/server/conversations/provider";
import { DEFAULT_CONVERSATION_AUTO_CLOSE_MESSAGE, validConversationAutoCloseMinutes } from "@/server/conversations/conversation-lifecycle";

const templateNameSchema = z.string().trim().regex(/^[a-z0-9_]{1,512}$/).nullable();
const templateLanguageSchema = z.string().trim().regex(/^[a-z]{2}_[A-Z]{2}$/);
const customTemplatesSchema = z.partialRecord(z.enum(ORDER_NOTIFICATION_TYPES), z.string().trim().min(1).max(1000)).default({});

const settingsSchema = z.object({
  botOnlyWhenOpen: z.boolean().optional(),
  whatsappEnabled: z.boolean(), phoneNumberId: z.string().trim().min(1).max(120).nullable(), businessAccountId: z.string().trim().min(1).max(120).nullable(),
  accessTokenSecretRef: z.string().trim().regex(/^[A-Z][A-Z0-9_]{2,100}$/).nullable(), appSecretSecretRef: z.string().trim().regex(/^[A-Z][A-Z0-9_]{2,100}$/).nullable(),
  botEnabled: z.boolean(), aiEnabled: z.boolean(), whatsappOrdersEnabled: z.boolean(), greetingEnabled: z.boolean(), greetingTemplate: z.string().trim(), greetingFallbackMessage: z.string().trim(),
  botMenuMode: z.enum(WHATSAPP_BOT_MENU_MODES), botDisplayName: z.string().trim().max(60).nullable(), handoffMessage: z.string().trim(), unknownMessage: z.string().trim(),
  conversationAutoCloseEnabled: z.boolean(), botAutoCloseMinutes: z.number().int(), humanAutoCloseMinutes: z.number().int(),
  keepOpenWhileOrderActive: z.boolean(), sendAutoCloseMessage: z.boolean(), autoCloseMessage: z.string().trim(),
  orderNotificationsEnabled: z.boolean(), orderNotificationPreset: z.enum(WHATSAPP_AUTOMATION_PRESETS),
  notifyOrderReceived: z.boolean(), notifyOrderConfirmed: z.boolean(), notifyProductionPreparing: z.boolean(), notifyPaymentPaid: z.boolean(),
  notifyPickupReady: z.boolean(), notifyPickupCompleted: z.boolean(), notifyOutForDelivery: z.boolean(), notifyDelivered: z.boolean(), notifyOrderCanceled: z.boolean(),
  orderNotificationCustomTemplates: customTemplatesSchema,
  orderNotificationTemplateName: templateNameSchema, orderNotificationTemplateLanguage: templateLanguageSchema,
}).superRefine((value, ctx) => {
  if (!validateGreetingTemplate(value.greetingTemplate, { requireMenuLink: value.botMenuMode === "menu_first" })) ctx.addIssue({ code: "custom", path: ["greetingTemplate"], message: value.botMenuMode === "menu_first" ? "Nesse modo, a saudação deve incluir o link do cardápio e não pode conter links externos digitados manualmente." : "A saudação contém texto, link ou marcador inválido." });
  if (!validateGreetingFallback(value.greetingFallbackMessage)) ctx.addIssue({ code: "custom", path: ["greetingFallbackMessage"], message: "Revise a mensagem alternativa. Ela não pode conter links externos digitados manualmente." });
  if (!validateBotDisplayName(value.botDisplayName)) ctx.addIssue({ code: "custom", path: ["botDisplayName"], message: "O nome do robô deve ter entre 2 e 60 caracteres e não pode conter links." });
  if (!validateBotReplyMessage(value.handoffMessage)) ctx.addIssue({ code: "custom", path: ["handoffMessage"], message: "Revise a mensagem de transferência para atendente." });
  if (!validateBotReplyMessage(value.unknownMessage)) ctx.addIssue({ code: "custom", path: ["unknownMessage"], message: "Revise a mensagem usada quando o robô não entender." });
  if (!validConversationAutoCloseMinutes(value.botAutoCloseMinutes)) ctx.addIssue({ code: "custom", path: ["botAutoCloseMinutes"], message: "Escolha entre 5 minutos e 24 horas para conversas com o robô." });
  if (!validConversationAutoCloseMinutes(value.humanAutoCloseMinutes)) ctx.addIssue({ code: "custom", path: ["humanAutoCloseMinutes"], message: "Escolha entre 5 minutos e 24 horas para atendimento humano." });
  if (!validateBotReplyMessage(value.autoCloseMessage)) ctx.addIssue({ code: "custom", path: ["autoCloseMessage"], message: "Revise a mensagem de encerramento automático." });
  if (value.orderNotificationsEnabled && !value.whatsappEnabled) ctx.addIssue({ code: "custom", path: ["orderNotificationsEnabled"], message: "Ative o WhatsApp antes das atualizações automáticas de pedido." });
  if (value.whatsappOrdersEnabled && (!value.whatsappEnabled || !value.botEnabled)) ctx.addIssue({ code: "custom", path: ["whatsappOrdersEnabled"], message: "Ative o WhatsApp e o atendimento automático antes de aceitar pedidos pela conversa." });
  for (const [key, text] of Object.entries(value.orderNotificationCustomTemplates)) {
    const validation = validateOrderNotificationTextTemplate(text);
    if (!validation.ok) ctx.addIssue({ code: "custom", path: ["orderNotificationCustomTemplates", key], message: validation.message });
  }
});
export type ConversationSettingsInput = z.infer<typeof settingsSchema>;

export type WhatsAppCoexistenceDiagnostics = WhatsAppCoexistenceObservabilitySnapshot & {
  enabled: true;
  echoDeliveryObserved: boolean;
  actionRequired: boolean;
};

export type WhatsAppChannelHealth = {
  status: "disabled" | "misconfigured" | "connected" | "provider_unavailable" | "invalid_credentials";
  message: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  graphVersion: string | null;
  actionRequired: boolean;
  coexistence: WhatsAppCoexistenceDiagnostics | null;
};
function requireStoreId(storeId: string | null) { if (!storeId) throw new Error("Selecione uma unidade para configurar Conversas."); return storeId; }
const emptyHealth = (
  status: WhatsAppChannelHealth["status"],
  message: string,
  graphVersion: string | null = null,
  coexistence: WhatsAppCoexistenceDiagnostics | null = null,
): WhatsAppChannelHealth => ({
  status,
  message,
  displayPhoneNumber: null,
  verifiedName: null,
  qualityRating: null,
  graphVersion,
  actionRequired: status === "misconfigured" || status === "invalid_credentials" || Boolean(coexistence?.actionRequired),
  coexistence,
});

type MetaSubscribedAppsPayload = {
  data?: Array<{ whatsapp_business_api_data?: { id?: string | number | null } | null }>;
  error?: { code?: number; message?: string; type?: string };
};

async function inspectMetaAppSubscription(
  wabaId: string,
  accessToken: string,
  graphVersion: string,
): Promise<{ status: MetaSubscriptionStatus; errorKind: string | null }> {
  const appId = process.env.META_APP_ID?.trim();
  if (!appId) return { status: "action_required", errorKind: "platform_configuration_missing" };
  try {
    const response = await fetch(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(wabaId)}/subscribed_apps`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json().catch(() => null) as MetaSubscribedAppsPayload | null;
    if (!response.ok || !payload) {
      const message = payload?.error?.message?.toLowerCase() ?? "";
      const unsupported = message.includes("unsupported") || message.includes("not supported");
      return {
        status: unsupported ? "not_supported" : "action_required",
        errorKind: payload?.error?.code == null ? `meta_http_${response.status}` : `meta_${payload.error.code}`,
      };
    }
    const subscribed = (payload.data ?? []).some(
      (entry) => String(entry.whatsapp_business_api_data?.id ?? "") === appId,
    );
    return subscribed
      ? { status: "subscribed", errorKind: null }
      : { status: "not_subscribed", errorKind: "meta_subscription_not_confirmed" };
  } catch {
    return { status: "action_required", errorKind: "meta_subscription_check_failed" };
  }
}

const settingsSelect = "whatsapp_enabled, provider, whatsapp_phone_number_id, whatsapp_business_account_id, access_token_secret_ref, app_secret_secret_ref, default_bot_enabled, bot_only_when_open, ai_enabled, whatsapp_orders_enabled, greeting_enabled, greeting_template, greeting_fallback_message, bot_menu_mode, bot_display_name, handoff_message, unknown_intent_message, conversation_auto_close_enabled, bot_auto_close_minutes, human_auto_close_minutes, keep_open_while_order_active, send_auto_close_message, auto_close_message, order_notifications_enabled, order_notification_preset, notify_order_received, notify_order_confirmed, notify_production_preparing, notify_payment_paid, notify_pickup_ready, notify_pickup_completed, notify_out_for_delivery, notify_delivered, notify_order_canceled, order_notification_custom_templates, order_notification_template_name, order_notification_template_language";

export class ConversationSettingsService {
  static async load() {
    const context = await ModuleAccessService.requireWithPermission("conversations", PERMISSIONS.INTEGRATIONS_MANAGE); const storeId = requireStoreId(context.storeId); const admin = createAdminClient();
    const { data, error } = await admin.from("store_conversation_settings").select(settingsSelect).eq("organization_id", context.organizationId).eq("store_id", storeId).maybeSingle();
    if (error) throw error; return data;
  }
  static async health(): Promise<WhatsAppChannelHealth> {
    const context = await ModuleAccessService.requireWithPermission("conversations", PERMISSIONS.INTEGRATIONS_MANAGE); const storeId = requireStoreId(context.storeId); const admin = createAdminClient();
    const { data: settings, error } = await admin.from("store_conversation_settings")
      .select("whatsapp_enabled, provider, whatsapp_phone_number_id, whatsapp_business_account_id, access_token_secret_ref, app_secret_secret_ref, connection_mode")
      .eq("organization_id", context.organizationId).eq("store_id", storeId).maybeSingle();
    if (error) throw error; if (!settings?.whatsapp_enabled) return emptyHealth("disabled", "WhatsApp desativado nesta unidade.");
    if (settings.provider !== "meta_cloud" || !settings.whatsapp_phone_number_id || !settings.access_token_secret_ref || !settings.app_secret_secret_ref) return emptyHealth("misconfigured", "O WhatsApp precisa de configuração para funcionar nesta unidade.");
    let graphVersion: string; let accessToken: string;
    try { graphVersion = resolveWhatsAppGraphVersion(); accessToken = resolveWhatsAppAccessToken(settings.access_token_secret_ref); resolveWhatsAppAppSecret(settings.app_secret_secret_ref); }
    catch { return emptyHealth("misconfigured", "A conexão do WhatsApp precisa ser revisada pelo suporte do PedeAqui."); }

    let coexistence: WhatsAppCoexistenceDiagnostics | null = null;
    if (settings.connection_mode === "coexistence") {
      const subscription = settings.whatsapp_business_account_id
        ? await inspectMetaAppSubscription(settings.whatsapp_business_account_id, accessToken, graphVersion)
        : { status: "action_required" as const, errorKind: "waba_id_missing" };
      await WhatsAppCoexistenceObservability.recordSubscriptionCheck(
        context.organizationId,
        storeId,
        subscription.status,
        subscription.errorKind,
      );
      const snapshot = await WhatsAppCoexistenceObservability.load(context.organizationId, storeId);
      coexistence = {
        ...snapshot,
        enabled: true,
        subscriptionStatus: subscription.status,
        subscriptionCheckedAt: snapshot.subscriptionCheckedAt ?? new Date().toISOString(),
        lastSubscriptionErrorKind: subscription.errorKind,
        echoDeliveryObserved: Boolean(snapshot.lastEchoWebhookAt),
        actionRequired: subscriptionNeedsAction(subscription.status),
      };
    }

    try {
      const inspected = await new WhatsAppCloudProvider(accessToken).inspectPhoneNumber(settings.whatsapp_phone_number_id);
      const actionRequired = Boolean(coexistence?.actionRequired);
      return {
        status: "connected",
        message: actionRequired ? "WhatsApp conectado, mas a assinatura da Meta precisa de revisão." : "WhatsApp conectado e pronto para uso.",
        displayPhoneNumber: inspected.displayPhoneNumber,
        verifiedName: inspected.verifiedName,
        qualityRating: inspected.qualityRating,
        graphVersion,
        actionRequired,
        coexistence,
      };
    }
    catch (healthError) {
      if (healthError instanceof WhatsAppProviderError && !healthError.retryable) return emptyHealth("invalid_credentials", "A conexão com a Meta precisa ser refeita.", graphVersion, coexistence);
      return emptyHealth("provider_unavailable", "A Meta está temporariamente indisponível. Tente novamente em alguns instantes.", graphVersion, coexistence);
    }
  }
  static async save(input: ConversationSettingsInput) {
    const values = settingsSchema.parse(input); const context = await ModuleAccessService.requireWithPermission("conversations", PERMISSIONS.INTEGRATIONS_MANAGE); const storeId = requireStoreId(context.storeId);
    if (values.whatsappEnabled && (!values.phoneNumberId || !values.accessTokenSecretRef || !values.appSecretSecretRef)) throw new Error("Conclua a conexão do WhatsApp antes de ativar o canal nesta unidade.");
    if (values.aiEnabled && !values.botEnabled) throw new Error("Ative o atendimento automático antes de habilitar a IA.");
    if (values.whatsappOrdersEnabled && (!values.botEnabled || !values.whatsappEnabled)) throw new Error("Ative o WhatsApp e o atendimento automático antes de aceitar pedidos pela conversa.");
    if (values.greetingEnabled && (!values.whatsappEnabled || !values.botEnabled)) throw new Error("Ative o WhatsApp e o atendimento automático antes da saudação automática.");
    const admin = createAdminClient();
    const row = {
      organization_id: context.organizationId, store_id: storeId, whatsapp_enabled: values.whatsappEnabled, provider: "meta_cloud", whatsapp_phone_number_id: values.phoneNumberId, whatsapp_business_account_id: values.businessAccountId,
      access_token_secret_ref: values.accessTokenSecretRef, app_secret_secret_ref: values.appSecretSecretRef, default_bot_enabled: values.botEnabled, bot_only_when_open: values.botOnlyWhenOpen ?? false, ai_enabled: values.aiEnabled, whatsapp_orders_enabled: values.whatsappOrdersEnabled, greeting_enabled: values.greetingEnabled,
      greeting_template: values.greetingTemplate || DEFAULT_WHATSAPP_GREETING, greeting_fallback_message: values.greetingFallbackMessage || DEFAULT_WHATSAPP_GREETING_FALLBACK,
      bot_menu_mode: values.botMenuMode, bot_display_name: values.botDisplayName, handoff_message: values.handoffMessage || DEFAULT_WHATSAPP_HANDOFF_MESSAGE, unknown_intent_message: values.unknownMessage || DEFAULT_WHATSAPP_UNKNOWN_MESSAGE,
      conversation_auto_close_enabled: values.conversationAutoCloseEnabled, bot_auto_close_minutes: values.botAutoCloseMinutes, human_auto_close_minutes: values.humanAutoCloseMinutes,
      keep_open_while_order_active: values.keepOpenWhileOrderActive, send_auto_close_message: values.sendAutoCloseMessage, auto_close_message: values.autoCloseMessage || DEFAULT_CONVERSATION_AUTO_CLOSE_MESSAGE,
      order_notifications_enabled: values.orderNotificationsEnabled, order_notification_preset: values.orderNotificationPreset,
      notify_order_received: values.notifyOrderReceived, notify_order_confirmed: values.notifyOrderConfirmed, notify_production_preparing: values.notifyProductionPreparing,
      notify_payment_paid: values.notifyPaymentPaid, notify_pickup_ready: values.notifyPickupReady, notify_pickup_completed: values.notifyPickupCompleted,
      notify_out_for_delivery: values.notifyOutForDelivery, notify_delivered: values.notifyDelivered, notify_order_canceled: values.notifyOrderCanceled,
      order_notification_custom_templates: values.orderNotificationCustomTemplates,
      order_notification_template_name: values.orderNotificationTemplateName, order_notification_template_language: values.orderNotificationTemplateLanguage, updated_by: context.userId, updated_at: new Date().toISOString(),
    };
    const { data, error } = await admin.from("store_conversation_settings").upsert(row, { onConflict: "store_id" }).select(settingsSelect).single();
    if (error) throw error;
    await AuditService.record(context, { action: "conversations.settings_updated", entityType: "store_conversation_settings", entityId: storeId, after: {
      whatsapp_enabled: data.whatsapp_enabled, provider: data.provider, whatsapp_phone_number_id: data.whatsapp_phone_number_id, whatsapp_business_account_id: data.whatsapp_business_account_id,
      access_token_secret_ref: data.access_token_secret_ref, app_secret_secret_ref: data.app_secret_secret_ref, default_bot_enabled: data.default_bot_enabled, bot_only_when_open: data.bot_only_when_open, ai_enabled: data.ai_enabled, whatsapp_orders_enabled: data.whatsapp_orders_enabled, greeting_enabled: data.greeting_enabled,
      order_notifications_enabled: data.order_notifications_enabled, order_notification_preset: data.order_notification_preset, notify_order_received: data.notify_order_received,
      notify_order_confirmed: data.notify_order_confirmed, notify_production_preparing: data.notify_production_preparing, notify_payment_paid: data.notify_payment_paid,
      notify_pickup_ready: data.notify_pickup_ready, notify_pickup_completed: data.notify_pickup_completed, notify_out_for_delivery: data.notify_out_for_delivery,
      notify_delivered: data.notify_delivered, notify_order_canceled: data.notify_order_canceled,
      order_notification_custom_template_keys: Object.keys(data.order_notification_custom_templates ?? {}),
      order_notification_template_name: data.order_notification_template_name, order_notification_template_language: data.order_notification_template_language,
      bot_menu_mode: data.bot_menu_mode, bot_display_name: data.bot_display_name,
      conversation_auto_close_enabled: data.conversation_auto_close_enabled, bot_auto_close_minutes: data.bot_auto_close_minutes,
      human_auto_close_minutes: data.human_auto_close_minutes, keep_open_while_order_active: data.keep_open_while_order_active,
      send_auto_close_message: data.send_auto_close_message,
    } });
    return data;
  }
}
