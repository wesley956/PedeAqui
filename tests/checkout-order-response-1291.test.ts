import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(), recover: vi.fn(), capture: vi.fn(), recognition: vi.fn(),
  setCookie: vi.fn(), after: vi.fn<(task: () => Promise<void>) => void>(),
  notificationWorker: vi.fn(), pix: vi.fn(), warn: vi.fn(), captureExperience: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "opaque-cart-token" }), set: mocks.setCookie }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`redirect:${url}`); } }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/orders/order-service", () => ({ OrderService: { createFromCheckout: mocks.create, recoverFromCheckout: mocks.recover } }));
vi.mock("@/server/conversations/order-notification-context-service", () => ({ OrderNotificationContextService: { capture: mocks.capture } }));
vi.mock("@/server/conversations/order-notification-worker", () => ({ runOrderWhatsAppNotificationWorker: mocks.notificationWorker }));
vi.mock("@/server/payments/order-pix-dispatch", () => ({ scheduleOrderPixCharge: mocks.pix }));
vi.mock("@/server/customers/recognition-service", () => ({ CustomerRecognitionService: { issueFromOrder: mocks.recognition } }));
vi.mock("@/server/observability/logger", () => ({ logger: { warn: mocks.warn } }));
vi.mock("@/server/product-experience/product-experience-service", () => ({
  ProductExperienceService: { capture: mocks.captureExperience },
}));
import { createOrderFromCheckoutAction, recoverCheckoutOrderAction } from "@/features/orders/actions";
import { readRecentOrders, recentOrdersCookieName } from "@/server/orders/recent-order-token";

const result = { order_id: "76000000-0000-4000-8000-000000000004", display_number: 203, accessToken: "private-tracking-token-for-isolated-fixture" };
function form(slug = "loja-teste") { const value = new FormData(); value.set("storeSlug", slug); return value; }

describe("successful order response is independent of notification transport (#1291)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue(result); mocks.recover.mockResolvedValue(result);
    mocks.capture.mockResolvedValue(true); mocks.recognition.mockResolvedValue(null);
  });
  it("sets tracking access and redirects after notification context transport throws", async () => {
    mocks.capture.mockRejectedValue(new Error("sensitive transport details"));
    await expect(createOrderFromCheckoutAction(form())).rejects.toThrow(`redirect:/m/loja-teste/pedido/${result.order_id}`);
    expect(mocks.setCookie).toHaveBeenCalledWith(expect.stringContaining(result.order_id), result.accessToken, expect.objectContaining({ httpOnly: true, sameSite: "lax" }));
    expect(mocks.warn).toHaveBeenCalledWith("checkout_notification_context_failed", { orderId: result.order_id, errorType: "Error" });
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain("sensitive transport details");
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const recent = mocks.setCookie.mock.calls.find(call => call[0] === recentOrdersCookieName("loja-teste"));
    expect(readRecentOrders(recent?.[1])).toEqual([{ orderId: result.order_id, accessToken: result.accessToken }]);
  });
  it("keeps the committed order accessible after the deferred WhatsApp worker fails", async () => {
    mocks.notificationWorker.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(createOrderFromCheckoutAction(form())).rejects.toThrow(`redirect:/m/loja-teste/pedido/${result.order_id}`);
    expect(mocks.notificationWorker).not.toHaveBeenCalled();
    const task = mocks.after.mock.calls[0]?.[0];
    expect(task).toBeDefined();
    await expect(task?.()).resolves.toBeUndefined();
    expect(mocks.notificationWorker).toHaveBeenCalledWith({ limit: 25, orderId: result.order_id });
    expect(mocks.warn).toHaveBeenCalledWith("order_notification_dispatch_failed", {
      reason: "checkout.order_created", orderId: result.order_id, targeted: true, errorType: "Error",
    });
    await expect(recoverCheckoutOrderAction(form())).rejects.toThrow(`redirect:/m/loja-teste/pedido/${result.order_id}`);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it("schedules a sanitized checkout failure for the store verified by OrderService", async () => {
    const scope = { organizationId: "verified-org", storeId: "verified-store" };
    mocks.create.mockImplementationOnce(async (_slug, _token, _channel, onConfirmationFailure) => {
      onConfirmationFailure(scope);
      throw new Error("private database error");
    });
    await expect(createOrderFromCheckoutAction(form())).rejects.toThrow("private database error");
    expect(mocks.captureExperience).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const task = mocks.after.mock.calls[0]?.[0];
    expect(task).toBeDefined();
    await task?.();
    expect(mocks.captureExperience).toHaveBeenCalledExactlyOnceWith({ ...scope, userId: null }, {
      eventName: "px.checkout.step",
      outcome: "failure",
      source: "server",
      metadata: { step: "confirmation", action: "submit" },
    });
  });
  it("recovers an existing order using the opaque cart credential without creating another", async () => {
    await expect(recoverCheckoutOrderAction(form())).rejects.toThrow(`redirect:/m/loja-teste/pedido/${result.order_id}`);
    expect(mocks.recover).toHaveBeenCalledWith("loja-teste", "opaque-cart-token");
    expect(mocks.create).not.toHaveBeenCalled();
    const recent = mocks.setCookie.mock.calls.find(call => call[0] === recentOrdersCookieName("loja-teste"));
    expect(readRecentOrders(recent?.[1])).toEqual([{ orderId: result.order_id, accessToken: result.accessToken }]);
  });
  it("does not create or issue tracking access when no order exists", async () => {
    mocks.recover.mockResolvedValue(null);
    await expect(recoverCheckoutOrderAction(form())).resolves.toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.setCookie).not.toHaveBeenCalled();
  });
  it("rejects an invalid slug before any recovery lookup", async () => {
    await expect(recoverCheckoutOrderAction(form("../outra-loja"))).rejects.toThrow("redirect:/");
    expect(mocks.recover).not.toHaveBeenCalled();
  });
});
