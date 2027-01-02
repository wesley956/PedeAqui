import "server-only";

import { printClaimPreparationBudgetMs, printClaimReleaseBudgetMs, PrintClaimPreparationError, withinPrintClaimDeadline } from "@/server/printing/claim-preparation";

import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { authorize } from "@/server/access/authorize";
import { PERMISSIONS } from "@/server/access/permissions";
import { AuditService } from "@/server/audit/audit-service";
import { sanitizeExternalOrderPresentation } from "@/features/orders/external-order-presentation";
import { agentAuthCacheTtlMs, TtlCache } from "@/server/printing/agent-request-cache";
import { printLineSpacingSchema } from "@/server/printing/print-line-spacing-service";
import { hashPrintAgentToken } from "@/server/printing/agent-token";
import { prependExternalPrintIdentity, withExternalPrintIdentity } from "@/server/printing/external-print-presentation";
import { renderPrintDocument, resolveOrderPrintPreferences, type PrintDocumentType } from "@/server/printing/templates";

const uuid = z.string().uuid();
const textSize = z.enum(["normal", "large", "extra_large"]);
const SETUP_TEST_REPLAY_WINDOW_MS = 2 * 60_000;
const SETUP_TEST_RACE_BUCKET_MS = 15_000;
const heartbeatSchema = z.object({
  version: z.string().trim().max(80).nullable().optional(),
  capabilities: z.record(z.string(), z.unknown()).default({}),
  printers: z.array(z.object({
    id: z.string().uuid(),
    status: z.enum(["unknown", "online", "offline", "degraded"]),
    error: z.string().max(2000).nullable().optional(),
  })).max(100).default([]),
});

type AuthenticatedAgent = {
  id: string;
  organization_id: string;
  store_id: string;
  name: string;
};

// Chave = hash do token (nunca o token em si). Só respostas válidas entram no cache:
// token inválido continua sendo checado no banco a cada requisição.
const authenticatedAgentCache = new TtlCache<AuthenticatedAgent | null>(agentAuthCacheTtlMs);

export function invalidatePrintAgentAuthCache(agentId?: string) {
  if (!agentId) {
    authenticatedAgentCache.clear();
    return;
  }
  authenticatedAgentCache.deleteWhere((agent) => agent?.id === agentId);
}

export class PrintQueueService {
  static async authenticateAgent(rawToken: string): Promise<AuthenticatedAgent | null> {
    if (rawToken.length < 20 || rawToken.length > 200) return null;
    const tokenHash = hashPrintAgentToken(rawToken);
    return authenticatedAgentCache.getOrLoad(tokenHash, async () => {
      const admin = createAdminClient();
      const { data, error } = await admin.from("print_agents")
        .select("id, organization_id, store_id, name")
        .eq("token_hash", tokenHash)
        .eq("active", true)
        .maybeSingle();
      if (error) throw error;
      return data;
    }, (agent) => agent !== null);
  }

  static async claim(agent: AuthenticatedAgent, limit = 5, deadline = Date.now() + printClaimPreparationBudgetMs) {
    if (Date.now() >= deadline) throw new PrintClaimPreparationError();
    const safeLimit = z.number().int().min(1).max(20).parse(limit);
    const admin = createAdminClient();
    const { data, error } = await admin.rpc("print_agent_claim_internal", { p_agent_id: agent.id, p_limit: safeLimit });
    if (error) throw error;
    const jobs = Array.isArray(data) ? data : [];
    if (jobs.length === 0) return [];

    // No response (and therefore no physical print) has been handed to the agent yet.
    // Keep failed jobs owned by their existing failure RPC; do not race its retry/fallback.
    const releasable = new Map(jobs.map((job) => [job.id, job]));
    try {
      return await withinPrintClaimDeadline(deadline, async (signal) => {
        const printerIds = [...new Set(jobs.map((job) => String(job.printer_id)))];
        const orderIds = [...new Set(jobs.map((job) => typeof job.order_id === "string" ? job.order_id : null).filter((id): id is string => Boolean(id)))];
        const externalPromise = orderIds.length > 0
          ? admin.from("external_orders")
            .select("order_id, provider, external_order_id, payment_owner, logistics_owner, sync_status, last_snapshot")
            .eq("organization_id", agent.organization_id)
            .eq("store_id", agent.store_id)
            .in("order_id", orderIds).abortSignal(signal)
          : Promise.resolve({ data: [], error: null });
        const [
          { data: printers, error: printerError },
          { data: preferences, error: preferencesError },
          { data: externalRows, error: externalError },
        ] = await Promise.all([
          admin.from("printers")
            .select("id, name, connection_type, connection_address, connection_port, paper_width_mm")
            .eq("organization_id", agent.organization_id)
            .eq("store_id", agent.store_id)
            .in("id", printerIds).abortSignal(signal),
          admin.from("store_print_preferences")
            .select("show_customer_name, show_customer_phone, show_delivery_address, show_item_modifiers, show_item_notes, show_prices, show_payment, show_footer, footer_text, text_size, item_layout, order_section_title, drinks_section_title, drink_category_ids")
            .eq("organization_id", agent.organization_id)
            .eq("store_id", agent.store_id)
            .abortSignal(signal).maybeSingle(),
          externalPromise,
        ]);
        if (printerError) throw printerError;
        if (preferencesError) throw preferencesError;
        if (externalError) throw externalError;
        const printPreferences = resolveOrderPrintPreferences(preferences);
        const byId = new Map((printers ?? []).map((printer) => [printer.id, printer]));
        const externalByOrderId = new Map<string, NonNullable<ReturnType<typeof sanitizeExternalOrderPresentation>>>();
        for (const row of externalRows ?? []) {
          const external = sanitizeExternalOrderPresentation({
            provider: String(row.provider ?? ""),
            external_order_id: String(row.external_order_id ?? ""),
            payment_owner: String(row.payment_owner ?? ""),
            logistics_owner: typeof row.logistics_owner === "string" ? row.logistics_owner : null,
            sync_status: String(row.sync_status ?? "attention"),
            last_snapshot: row.last_snapshot,
          });
          if (external && typeof row.order_id === "string") externalByOrderId.set(row.order_id, external);
        }

        const ready = [];
        for (const job of jobs) {
          signal.throwIfAborted();
          const printer = byId.get(String(job.printer_id));
          if (!printer) {
            releasable.delete(job.id);
            await admin.rpc("print_agent_fail_internal", { p_agent_id: agent.id, p_job_id: job.id, p_error: "printer configuration unavailable" });
            continue;
          }
          try {
            const jobTextSize = textSize.catch("normal").parse(job.text_size);
            const jobPreferences = { ...printPreferences, text_size: jobTextSize };
            const external = typeof job.order_id === "string" ? externalByOrderId.get(job.order_id) ?? null : null;
            const payload = external ? withExternalPrintIdentity(job.payload, external) : job.payload;
            const rendered = job.rendered_content || (() => {
              const document = renderPrintDocument(
                payload,
                String(job.document_type) as PrintDocumentType,
                Number(printer.paper_width_mm),
                Boolean(job.is_reprint),
                jobPreferences,
              );
              return external ? prependExternalPrintIdentity(document, external) : document;
            })();
            if (!job.rendered_content) {
              const { error: updateError } = await admin.from("print_jobs")
                .update({ rendered_content: rendered, payload, updated_at: new Date().toISOString() })
                .eq("id", job.id).eq("claimed_by_agent_id", agent.id).eq("status", "processing")
                .eq("attempts", job.attempts).eq("processing_at", job.processing_at).abortSignal(signal);
              if (updateError) throw updateError;
            }
            signal.throwIfAborted();
            ready.push({
              id: job.id,
              copies: Number(job.copies),
              documentType: String(job.document_type),
              renderedContent: rendered,
              textSize: jobTextSize,
              lineSpacing: printLineSpacingSchema.catch("normal").parse(job.line_spacing),
              printer: {
                id: printer.id,
                name: printer.name,
                connectionType: printer.connection_type,
                address: printer.connection_address,
                port: printer.connection_port,
                paperWidthMm: Number(printer.paper_width_mm),
              },
            });
          } catch (renderError) {
            if (signal.aborted) throw renderError;
            releasable.delete(job.id);
            const message = renderError instanceof Error ? renderError.message : "render failed";
            await admin.rpc("print_agent_fail_internal", { p_agent_id: agent.id, p_job_id: job.id, p_error: message.slice(0, 2000) });
          }
        }
        signal.throwIfAborted();
        return ready;
      });
    } catch {
      const releasedAt = new Date().toISOString();
      const releaseSignal = AbortSignal.timeout(printClaimReleaseBudgetMs);
      const releases = await Promise.allSettled([...releasable.values()].map(async (job) => {
        // Compare the exact reservation. A late request cannot release a newer attempt,
        // another agent's lease, a completed print or a concurrently cancelled job.
        const { error: releaseError } = await admin.from("print_jobs").update({
          status: "pending", available_at: releasedAt, processing_at: null,
          claimed_by_agent_id: null, lease_expires_at: null, updated_at: releasedAt,
          last_error: "Preparação interrompida antes do envio ao agente; aguardando nova tentativa.",
        }).eq("organization_id", agent.organization_id).eq("store_id", agent.store_id)
          .eq("id", job.id).eq("status", "processing").eq("claimed_by_agent_id", agent.id)
          .eq("attempts", job.attempts).eq("processing_at", job.processing_at).abortSignal(releaseSignal);
        if (releaseError) throw releaseError;
      }));
      console.warn("print_claim_preparation_retry", {
        agentId: agent.id, jobs: releasable.size,
        releaseFailures: releases.filter((result) => result.status === "rejected").length,
      });
      throw new PrintClaimPreparationError();
    }
  }

  static async acknowledge(agent: AuthenticatedAgent, jobId: string) {
    const admin = createAdminClient();
    const { error } = await admin.rpc("print_agent_ack_internal", { p_agent_id: agent.id, p_job_id: uuid.parse(jobId) });
    if (error) throw error;
  }

  static async fail(agent: AuthenticatedAgent, jobId: string, message: string) {
    const admin = createAdminClient();
    const { data, error } = await admin.rpc("print_agent_fail_internal", {
      p_agent_id: agent.id,
      p_job_id: uuid.parse(jobId),
      p_error: z.string().trim().min(1).max(2000).parse(message),
    });
    if (error) throw error;
    return data;
  }

  static async heartbeat(agent: AuthenticatedAgent, input: unknown) {
    const values = heartbeatSchema.parse(input);
    const admin = createAdminClient();
    const args = {
      p_agent_id: agent.id,
      p_version: values.version ?? null,
      p_capabilities: values.capabilities,
      p_printers: values.printers,
    };
    if (values.capabilities.onDemandDiagnostics === true) {
      const result = await admin.rpc("print_agent_heartbeat_diagnostic_internal", args);
      if (!result.error) return result.data as { ok: true; diagnostic: { id: string; expiresAt: string } | null };
      // A staggered schema rollout must never stop printing or heartbeat.
      // Fail closed for diagnostics while preserving the legacy liveness path.
    }
    const { error } = await admin.rpc("print_agent_heartbeat_internal", args);
    if (error) throw error;
    return { ok: true, diagnostic: null };
  }

  static async listCurrent(limit = 100) {
    const context = await authorize(PERMISSIONS.PRINTING_VIEW);
    if (!context.storeId) throw new Error("An active store is required");
    const admin = createAdminClient();
    const { data, error } = await admin.from("print_jobs")
      .select("id, order_id, station_id, printer_id, document_type, status, attempts, max_attempts, copies, available_at, processing_at, printed_at, failed_at, last_error, is_reprint, reprint_reason, created_at")
      .eq("organization_id", context.organizationId)
      .eq("store_id", context.storeId)
      .order("created_at", { ascending: false })
      .limit(Math.min(Math.max(limit, 1), 250));
    if (error) throw error;
    return { context, jobs: data ?? [] };
  }

  static async enqueueSetupTest(printerId: string) {
    const context = await authorize(PERMISSIONS.PRINTING_MANAGE);
    if (!context.storeId) throw new Error("An active store is required");
    const storeId = context.storeId;
    const admin = createAdminClient();
    const id = uuid.parse(printerId);
    const { data: printer, error: printerError } = await admin.from("printers")
      .select("id, name, active, agent_id")
      .eq("id", id)
      .eq("organization_id", context.organizationId)
      .eq("store_id", storeId)
      .maybeSingle();
    if (printerError) throw printerError;
    if (!printer?.active || !printer.agent_id) throw new Error("A impressora precisa estar ativa e conectada a um computador");

    const replaySince = new Date(Date.now() - SETUP_TEST_REPLAY_WINDOW_MS).toISOString();
    const { data: inFlight, error: inFlightError } = await admin.from("print_jobs")
      .select("id")
      .eq("organization_id", context.organizationId)
      .eq("store_id", storeId)
      .eq("printer_id", printer.id)
      .eq("template_key", "setup_test_v1")
      .eq("created_by", context.userId)
      .in("status", ["pending", "processing"])
      .gte("created_at", replaySince)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (inFlightError) throw inFlightError;
    if (inFlight?.id) return inFlight.id;

    const { data: route, error: routeError } = await admin.from("station_printers")
      .select("station_id")
      .eq("organization_id", context.organizationId)
      .eq("store_id", storeId)
      .eq("printer_id", printer.id)
      .eq("active", true)
      .order("priority", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (routeError) throw routeError;

    const rendered = [
      "PEDEAQUI",
      "",
      "IMPRESSORA CONFIGURADA COM SUCESSO",
      "",
      `Impressora: ${printer.name}`,
      "",
      "Se voce esta lendo este papel,",
      "a conexao esta funcionando.",
      "",
      "Pode fechar a configuracao no painel.",
    ].join("\n");
    const bucket = Math.floor(Date.now() / SETUP_TEST_RACE_BUCKET_MS);
    const idempotencyKey = `setup-test:${storeId}:${printer.id}:${context.userId}:${bucket}`;
    const { data: job, error } = await admin.from("print_jobs").insert({
      organization_id: context.organizationId,
      store_id: storeId,
      order_id: null,
      station_id: route?.station_id ?? null,
      printer_id: printer.id,
      document_type: "custom",
      template_key: "setup_test_v1",
      template_version: 1,
      payload: { kind: "setup_test", printer_name: printer.name },
      rendered_content: rendered,
      status: "pending",
      priority: 10,
      copies: 1,
      idempotency_key: idempotencyKey,
      source: "panel",
      created_by: context.userId,
    }).select("id").single();
    if (error) {
      if (error.code === "23505") {
        const { data: replay, error: replayError } = await admin.from("print_jobs")
          .select("id")
          .eq("organization_id", context.organizationId)
          .eq("store_id", storeId)
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();
        if (replayError) throw replayError;
        if (replay?.id) return replay.id;
      }
      throw error;
    }
    await AuditService.record(context, {
      action: "print.setup_test_queued",
      entityType: "print_job",
      entityId: job.id,
      after: { printerId: printer.id, printerName: printer.name },
    });
    return job.id;
  }

  static async retry(jobId: string) {
    const context = await authorize(PERMISSIONS.PRINTING_MANAGE);
    if (!context.storeId) throw new Error("An active store is required");
    const admin = createAdminClient();
    const id = uuid.parse(jobId);
    const { data: job, error: readError } = await admin.from("print_jobs")
      .select("id, status, attempts")
      .eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId).maybeSingle();
    if (readError) throw readError;
    if (!job) throw new Error("Print job not found");
    if (job.status !== "failed") throw new Error("Only failed jobs can be retried manually");
    const { error } = await admin.from("print_jobs").update({
      status: "pending", attempts: 0, available_at: new Date().toISOString(), failed_at: null,
      claimed_by_agent_id: null, lease_expires_at: null, last_error: null, updated_at: new Date().toISOString(),
    }).eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId);
    if (error) throw error;
    await AuditService.record(context, { action: "print.job_retried", entityType: "print_job", entityId: id, before: job, after: { status: "pending", attempts: 0 } });
  }

  static async recognizePrinted(jobId: string, reason: string) {
    const context = await authorize(PERMISSIONS.PRINTING_MANAGE);
    if (!context.storeId) throw new Error("An active store is required");
    const id = uuid.parse(jobId);
    const safeReason = z.string().trim().min(5).max(500).parse(reason);
    const admin = createAdminClient();
    const { data: job, error: readError } = await admin.from("print_jobs")
      .select("id,status,attempts,last_error")
      .eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId).maybeSingle();
    if (readError) throw readError;
    if (!job) throw new Error("Print job not found");
    if (!new Set(["pending", "processing", "failed"]).has(job.status)) throw new Error("Print job cannot be manually recognized from current state");
    const now = new Date().toISOString();
    const { error } = await admin.from("print_jobs").update({
      status: "printed", printed_at: now, failed_at: null, claimed_by_agent_id: null, lease_expires_at: null,
      last_error: null, updated_at: now,
    }).eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId).in("status", ["pending", "processing", "failed"]);
    if (error) throw error;
    await AuditService.record(context, {
      action: "print.job_manually_recognized",
      entityType: "print_job",
      entityId: id,
      before: job,
      after: { status: "printed", recognition: "manual", reason: safeReason },
    });
  }

  static async cancel(jobId: string) {
    const context = await authorize(PERMISSIONS.PRINTING_MANAGE);
    if (!context.storeId) throw new Error("An active store is required");
    const admin = createAdminClient();
    const id = uuid.parse(jobId);
    const { data: job, error: readError } = await admin.from("print_jobs")
      .select("id, status")
      .eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId).maybeSingle();
    if (readError) throw readError;
    if (!job) throw new Error("Print job not found");
    if (!new Set(["pending", "failed"]).has(job.status)) throw new Error("Processing/printed jobs cannot be cancelled safely");
    const { error } = await admin.from("print_jobs").update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId);
    if (error) throw error;
    await AuditService.record(context, { action: "print.job_cancelled", entityType: "print_job", entityId: id, before: job, after: { status: "cancelled" } });
  }

  static async reprint(jobId: string, reason: string) {
    const context = await authorize(PERMISSIONS.PRINTING_REPRINT);
    if (!context.storeId) throw new Error("An active store is required");
    const id = uuid.parse(jobId);
    const safeReason = z.string().trim().min(3).max(500).parse(reason);
    const admin = createAdminClient();
    const { data: scoped } = await admin.from("print_jobs").select("id")
      .eq("id", id).eq("organization_id", context.organizationId).eq("store_id", context.storeId).maybeSingle();
    if (!scoped) throw new Error("Print job not found");
    const { data, error } = await admin.rpc("reprint_job_internal", {
      p_job_id: id, p_reason: safeReason, p_actor_user_id: context.userId,
    });
    if (error) throw error;
    return uuid.parse(data);
  }
}
