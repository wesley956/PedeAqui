import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const service = read("src/server/conversations/human-attention-alert-service.ts");
const alert = read("src/features/conversations/human-attention-alert.tsx");
const shell = read("src/components/layout/app-shell.tsx");
const layout = read("src/app/(app)/layout.tsx");

describe("global human attention alert", () => {
  it("uses the customer-requested unanswered projection inside the current tenant/store", () => {
    expect(service).toContain('admin.rpc("conversation_customer_attention_candidates_internal"');
    expect(service).toContain('p_organization_id: context.organizationId');
    expect(service).toContain('p_store_id: storeId');
    expect(service).toContain('customerAttentionSnapshot(data');
  });

  it("renders in the global app shell and links directly to the waiting queue", () => {
    expect(shell).toContain("<HumanAttentionAlert");
    expect(alert).toContain('status: "waiting_agent"');
    expect(alert).toContain("Ver solicitações");
    expect(alert).toContain("solicitações de atendimento pendentes");
  });

  it("updates from realtime conversation changes and only loads for authorized users", () => {
    expect(alert).toContain('table: "conversations"');
    expect(alert).not.toContain("router.refresh()");
    expect(alert).toContain("/api/conversations/human-attention?storeId=");
    expect(alert).toContain('status === "SUBSCRIBED" && reconnecting');
    expect(alert).toContain('document.addEventListener("visibilitychange", onVisible)');
    expect(alert).toContain('window.addEventListener("online", onOnline)');
    expect(layout).toContain("navigationAccess.moduleAvailability.conversations.available");
    expect(layout).toContain("HumanAttentionAlertService.load()");
  });
});
