import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { PERMISSIONS } from "@/server/access/permissions";
import { ModuleAccessService } from "@/server/modules/module-access-service";
import { customerAttentionSnapshot, type CustomerAttentionCandidate } from "@/server/conversations/human-attention-policy";

function requireStoreId(storeId: string | null) {
  if (!storeId) throw new Error("Selecione uma unidade para acessar Conversas.");
  return storeId;
}

export type HumanAttentionAlertData = {
  count: number;
  firstConversationId: string | null;
};

export class HumanAttentionAlertService {
  static async load(): Promise<HumanAttentionAlertData> {
    return (await this.snapshot()).alert;
  }

  static async snapshot(expectedStoreId?: string | null) {
    const context = await ModuleAccessService.requireWithPermission("conversations", PERMISSIONS.CONVERSATIONS_VIEW);
    const storeId = requireStoreId(context.storeId);
    if (expectedStoreId && expectedStoreId !== storeId) throw new Error("Store context changed");
    const admin = createAdminClient();

    const { data, error } = await admin.rpc("conversation_customer_attention_candidates_internal", {
      p_organization_id: context.organizationId,
      p_store_id: storeId,
    });

    if (error) throw error;

    if (!Array.isArray(data)) throw new Error("Resposta inválida ao conferir solicitações de atendimento.");
    return { storeId, alert: customerAttentionSnapshot(data as CustomerAttentionCandidate[]) };
  }
}
