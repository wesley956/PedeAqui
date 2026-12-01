import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubscriptionPixBillingService } from "@/server/billing/subscription-pix-billing-service";

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), credentials: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: mocks.from, rpc: mocks.rpc }),
}));
vi.mock("@/server/billing/platform-billing-source-service", () => ({
  PlatformBillingSourceService: { credentials: mocks.credentials },
}));

function query(result: Record<string, unknown>) {
  return {
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue(result),
    maybeSingle: vi.fn().mockResolvedValue(result),
    then: (resolve: (value: Record<string, unknown>) => unknown) => Promise.resolve(result).then(resolve),
  };
}

const charge = {
  id: "charge-a", provider_order_id: "order-a", external_reference: "PA_invoice_a_1", amount_cents: 5900, status: "pending",
};

function providerOrder(status = "pending", externalReference = charge.external_reference) {
  return Response.json({
    id: charge.provider_order_id,
    external_reference: externalReference,
    total_amount: "59.00",
    status,
    transactions: { payments: [{
      id: "payment-a",
      status,
      status_detail: status === "processed" ? "accredited" : "waiting_payment",
      amount: "59.00",
      payment_method: { id: "pix", type: "bank_transfer", qr_code: "fixture-qr" },
    }] },
  });
}

const fetchProvider = vi.fn<typeof fetch>();
const actor = "fixture-actor";

describe("subscription Pix issuance and reconciliation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", fetchProvider);
    mocks.credentials.mockResolvedValue({ access_token: "fixture-token", provider_account_id: "fixture-account" });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("passes the real adapter through QR creation, status lookup and paid confirmation", async () => {
    const insert = query({ data: { id: charge.id, status: "pending" }, error: null });
    mocks.from
      .mockReturnValueOnce(query({ count: 0, error: null }))
      .mockReturnValueOnce(insert)
      .mockReturnValueOnce(query({ data: charge, error: null }))
      .mockReturnValueOnce(query({ data: { ...charge, status: "paid" }, error: null }));
    fetchProvider.mockResolvedValueOnce(providerOrder()).mockResolvedValueOnce(providerOrder("processed"));
    mocks.rpc.mockResolvedValue({ data: { idempotent: false }, error: null });

    await SubscriptionPixBillingService.createCharge({
      organizationId: "organization-a", subscriptionId: "subscription-a", invoiceId: "invoice-a",
      amountCents: 5900, payerEmail: "fixture@example.com", actorUserId: actor,
    });
    expect(fetchProvider).toHaveBeenNthCalledWith(1, "https://api.mercadopago.com/v1/orders", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "x-idempotency-key": "pa-sub-pix:invoice-a:1" }),
    }));
    expect(insert.insert).toHaveBeenCalledWith(expect.objectContaining({
      status: "pending", amount_cents: 5900, qr_code: "fixture-qr", external_reference: charge.external_reference,
    }));

    await expect(SubscriptionPixBillingService.reconcileCharge(charge.id, actor)).resolves.toEqual({
      status: "paid", paymentRecorded: true, idempotent: false,
    });
    expect(fetchProvider).toHaveBeenNthCalledWith(2, "https://api.mercadopago.com/v1/orders/order-a", expect.objectContaining({ method: "GET" }));
    expect(mocks.rpc).toHaveBeenCalledWith("subscription_pix_charge_confirm_internal", expect.objectContaining({
      p_charge_id: charge.id, p_provider_order_id: "order-a", p_provider_payment_id: "payment-a", p_actor_user_id: actor,
    }));

    await expect(SubscriptionPixBillingService.reconcileCharge(charge.id, actor)).resolves.toEqual({
      status: "paid", paymentRecorded: false, idempotent: true,
    });
    expect(fetchProvider).toHaveBeenCalledTimes(2);
    expect(mocks.credentials).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("keeps a paid charge when a pending response arrives after concurrent settlement", async () => {
    const update = query({ data: null, error: null });
    mocks.from
      .mockReturnValueOnce(query({ data: charge, error: null }))
      .mockReturnValueOnce(update)
      .mockReturnValueOnce(query({ data: { status: "paid" }, error: null }));
    fetchProvider.mockResolvedValueOnce(providerOrder());

    await expect(SubscriptionPixBillingService.reconcileCharge(charge.id, actor)).resolves.toEqual({
      status: "paid", paymentRecorded: false, idempotent: true,
    });
    expect(update.eq.mock.calls).toEqual([["id", charge.id], ["status", "pending"]]);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("rejects a matching amount with a different external reference", async () => {
    mocks.from.mockReturnValueOnce(query({ data: charge, error: null }));
    fetchProvider.mockResolvedValueOnce(providerOrder("processed", "unrelated-invoice"));

    await expect(SubscriptionPixBillingService.reconcileCharge(charge.id, actor)).rejects.toThrow("order reference mismatch");
    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
