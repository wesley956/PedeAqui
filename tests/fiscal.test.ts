import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@/server/access/permissions";
import { FiscalArtifactService } from "@/server/fiscal/fiscal-artifact-service";
import type { FiscalProvider } from "@/server/fiscal/fiscal-provider";
import { FiscalReadService } from "@/server/fiscal/fiscal-read-service";
import { FiscalService } from "@/server/fiscal/fiscal-service";
import { ModuleAccessService, ModuleUnavailableError } from "@/server/modules/module-access-service";

const { authorize, context, createAdminClient } = vi.hoisted(() => {
  const context = { organizationId: "organization", storeId: "store", userId: "owner" };
  return { context, authorize: vi.fn(async () => context), createAdminClient: vi.fn() };
});

vi.mock("server-only", () => ({}));
vi.mock("@/server/access/authorize", () => ({ authorize, AuthorizationError: Error }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function read(path:string){ return readFileSync(join(process.cwd(),path),"utf8").toLowerCase(); }
const core=read("supabase/sql/74_fiscal_core.sql");
const operations=read("supabase/sql/75_fiscal_operations.sql");
const configuration=read("supabase/sql/76_fiscal_configuration.sql");
const webhooks=read("supabase/sql/77_fiscal_webhooks_storage.sql");
const indexes=read("supabase/sql/78_fiscal_fk_indexes.sql");
const outbound=read("supabase/sql/79_integration_outbound_webhooks.sql");
const outboundConfig=read("supabase/sql/80_integration_webhook_configuration.sql");
const service=read("src/server/fiscal/fiscal-service.ts");
const worker=read("src/server/fiscal/fiscal-worker.ts");
const webhookService=read("src/server/fiscal/fiscal-webhook-service.ts");
const webhookRoute=read("src/app/api/webhooks/fiscal/[integrationId]/route.ts");
const artifactService=read("src/server/fiscal/fiscal-artifact-service.ts");
const outboundWorker=read("src/server/integrations/outbound-webhook-worker.ts");
const registry=read("src/server/fiscal/fiscal-provider-registry.ts");
const page=read("src/app/(app)/fiscal/page.tsx");
const permissions=read("src/server/access/permissions.ts");

describe("fiscal domain contracts",()=>{
  it("keeps fiscal status independent from order state",()=>{ expect(core).toContain("create table public.fiscal_documents"); expect(core).toContain("draft','queued','processing','authorized','rejected','cancelled','contingency"); expect(operations).toContain("private.fiscal_can_transition"); expect(operations).toContain("when p_from='authorized' then p_to='cancelled'"); expect(operations).not.toContain("update public.orders set order_status"); });
  it("stores tax identifiers as text and snapshots fiscal item versions",()=>{ expect(core).toContain("issuer_tax_id text not null"); expect(core).toContain("ncm text"); expect(operations).toContain("issuer_snapshot"); expect(operations).toContain("fiscal_snapshot"); expect(operations).toContain("missing_profile"); expect(operations).toContain("all fiscal items require a fiscal profile before queue"); });
  it("freezes fiscal items after the document leaves draft",()=>{ expect(core).toContain("fiscal_items_lock_after_queue"); expect(core).toContain("fiscal items are immutable after document is queued"); });
  it("uses persistent lease/retry queue with skip locked",()=>{ expect(operations).toContain("create table public.fiscal_jobs"); expect(operations).toContain("for update skip locked"); expect(operations).toContain("lease_expires_at"); expect(operations).toContain("attempts < j.max_attempts"); expect(worker).toContain("fiscal_claim_jobs_internal"); expect(worker).toContain("fiscal_finish_job_internal"); });
});

describe("fiscal security boundaries",()=>{
  it("stores only secret references in the domain",()=>{ expect(core).toContain("secret_ref text"); expect(core).toContain("webhook_secret_ref text"); expect(core).toContain("certificate_ref text"); expect(service).not.toContain("process.env["); expect(worker).toContain("resolvesecretreference"); });
  const id = "00000000-0000-4000-8000-000000000001";
  const integration = { providerKey: "test", name: "Test Fiscal", environment: "sandbox" };
  const fiscalOperations = [
    ["read the fiscal dashboard", PERMISSIONS.FISCAL_VIEW, () => FiscalReadService.load()],
    ["sign artifact URLs", PERMISSIONS.FISCAL_VIEW, () => FiscalArtifactService.signedUrls(id)],
    ["configure a fiscal integration", PERMISSIONS.INTEGRATIONS_MANAGE, () => FiscalService.configureIntegration(integration)],
    ["configure a fiscal profile", PERMISSIONS.FISCAL_MANAGE, () => FiscalService.configureProfile({
      integrationId: id, issuerTaxId: "12345678000195", documentModel: "65", environment: "homologation", emissionPolicy: "manual",
    })],
    ["create a product fiscal profile", PERMISSIONS.FISCAL_MANAGE, () => FiscalService.createProductProfile({ productId: id })],
    ["create a fiscal draft", PERMISSIONS.FISCAL_ISSUE, () => FiscalService.createDraft({ orderId: id, documentModel: "65", idempotencyKey: "draft-123" })],
    ["queue a fiscal document", PERMISSIONS.FISCAL_ISSUE, () => FiscalService.queue({ fiscalDocumentId: id, idempotencyKey: "queue-123" })],
    ["cancel a fiscal document", PERMISSIONS.FISCAL_CANCEL, () => FiscalService.requestCancel({ fiscalDocumentId: id, reason: "teste", idempotencyKey: "cancel-123" })],
  ] as const;

  it.each(fiscalOperations)("requires the fiscal module to %s", async (_operation, permission, call) => {
    const denial = new ModuleUnavailableError("fiscal", "not_in_plan");
    const checkModule = vi.spyOn(ModuleAccessService, "require").mockRejectedValueOnce(denial);
    await expect(call()).rejects.toBe(denial);
    expect(authorize).toHaveBeenCalledWith(permission);
    expect(checkModule).toHaveBeenCalledWith("fiscal", context);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("configures a fiscal integration for the authorized unit", async () => {
    vi.spyOn(ModuleAccessService, "require").mockResolvedValueOnce({} as Awaited<ReturnType<typeof ModuleAccessService.require>>);
    const rpc = vi.fn(async () => ({ data: id, error: null }));
    createAdminClient.mockReturnValueOnce({ rpc });
    await expect(FiscalService.configureIntegration(integration)).resolves.toBe(id);
    expect(rpc).toHaveBeenCalledWith("fiscal_configure_integration_internal", expect.objectContaining({
      p_store_id: context.storeId, p_actor_user_id: context.userId, p_environment: "sandbox",
    }));
  });

  it("requires integrations permission for the outbound webhook before database access", async () => {
    const denial = new Error("missing integrations permission");
    authorize.mockRejectedValueOnce(denial);
    await expect(FiscalService.configureOutboundWebhook({
      integrationId: id, name: "Test", endpointUrl: "https://example.com", signingSecretRef: "test", eventTypes: ["order.created"],
    })).rejects.toBe(denial);
    expect(authorize).toHaveBeenCalledWith(PERMISSIONS.INTEGRATIONS_MANAGE);
    expect(createAdminClient).not.toHaveBeenCalled();
  });
  it("keeps core tables and RPCs server-only",()=>{ expect(core).toContain("from anon,authenticated"); expect(operations).toContain("to service_role"); expect(webhooks).toContain("fiscal_webhook_receipts_browser_deny"); expect(configuration).toContain("fiscal_configure_profile_internal"); expect(configuration).toMatch(/revoke all on function public\.fiscal_configure_profile_internal[^;]+from public,anon,authenticated/); });
  it("requires provider verification for webhooks and caps payload",()=>{ expect(webhookService).toContain("provider.verifywebhook"); expect(webhookService).toContain("invalid fiscal webhook signature"); expect(webhookRoute).toContain("1_000_000"); expect(webhooks).toContain("webhook replay payload mismatch"); });
  it("uses explicit adapter registry rather than dynamic code loading",()=>{ expect(registry).toContain("new map<string,fiscalprovider>()"); expect(registry).not.toContain("import("); expect(registry).not.toContain("eval("); });
});

describe("fiscal artifacts and UI",()=>{
  it("keeps artifacts in private storage with tenant-scoped paths",()=>{ expect(webhooks).toContain("'fiscal-artifacts','fiscal-artifacts',false"); expect(webhooks).toContain("invalid fiscal xml path scope"); expect(artifactService).toContain("createsignedurl"); expect(artifactService).toContain("${input.organizationid}/${input.storeid}/${input.fiscaldocumentid}"); });
  it("exposes fiscal UI and granular permissions",()=>{ for(const key of ["fiscal.view","fiscal.manage","fiscal.issue","fiscal.cancel","integrations.view","integrations.manage"]) expect(permissions).toContain(key); expect(page).toContain("pedidos aguardando documento"); expect(page).toContain("dados fiscais da unidade"); expect(page).toContain("dados fiscais dos produtos"); });
  it("covers foreign keys introduced by fiscal domain",()=>{ for(const name of ["fiscal_documents_integration_fk_idx","fiscal_items_order_item_fk_idx","fiscal_items_product_fk_idx","fiscal_jobs_integration_fk_idx","fiscal_webhook_receipts_integration_fk_idx"]) expect(indexes).toContain(name); });
});

describe("outbound integration contracts",()=>{
  it("creates one durable delivery per subscription and domain event",()=>{ expect(outbound).toContain("create table public.integration_webhook_deliveries"); expect(outbound).toContain("unique (subscription_id,domain_event_id)"); expect(outbound).toContain("domain_events_enqueue_integration_webhooks"); expect(outbound).toContain("new.event_type=any(s.event_types)"); });
  it("uses lease/retry and server-only RPCs",()=>{ expect(outbound).toContain("for update of d skip locked"); expect(outbound).toContain("integration_webhook_finish_internal"); expect(outbound).toContain("from public,anon,authenticated"); expect(outboundConfig).toContain("outbound webhook endpoint must use https"); });
  it("signs outbound requests and restricts egress",()=>{ expect(outboundWorker).toContain("outbound_webhook_allowed_hosts"); expect(outboundWorker).toContain("createhmac(\"sha256\""); expect(outboundWorker).toContain("redirect:\"manual\""); expect(outboundWorker).toContain("abortsignal.timeout(10_000)"); expect(outboundWorker).toContain("x-pedeaqui-signature"); });
});

describe("provider adapter contract",()=>{
  it("allows a fake adapter without coupling core domain to a vendor",async()=>{ const fake:FiscalProvider={ key:"fake.fiscal",async issue(){ return { status:"authorized" as const,providerDocumentId:"fake-1",accessKey:"351234",protocol:"135",artifacts:{ xml:"<nfe/>" } }; },async cancel(){ return { status:"cancelled" as const,cancellationProtocol:"cancel-1" }; },verifyWebhook(){ return true; },parseWebhook(){ return [{ externalEventId:"evt-1",providerDocumentId:"fake-1",status:"authorized" as const,accessKey:"351234",protocol:"135" }]; } }; const issued=await fake.issue({ document:{ id:"doc-1" },items:[] },{ providerKey:fake.key,environment:"homologation",secret:"test",config:{} }); expect(issued.status).toBe("authorized"); const cancelled=await fake.cancel({ document:{ id:"doc-1" },items:[],reason:"teste" },{ providerKey:fake.key,environment:"homologation",secret:"test",config:{} }); expect(cancelled.cancellationProtocol).toBe("cancel-1"); });
});
