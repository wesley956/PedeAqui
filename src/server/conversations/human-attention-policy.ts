import { normalizeGenericInformalPortuguese } from "@/server/conversations/generic-language-normalization";

// A technical escalation is not evidence that the customer asked for a person.
export function isExplicitHumanAttentionRequest(body: string | null | undefined) {
  const text = normalizeGenericInformalPortuguese(body)
    .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (text === "3") return true; // Existing WhatsApp menu: talk to the restaurant.
  const person = "(?:atendente|humano|pessoa|alguem|restaurante|equipe|responsavel)";
  if (new RegExp(`\\bnao\\s+(?:quero|preciso|desejo|vou)\\s+(?:(?:mais|falar|conversar|com|de|um|uma|o|a)\\s+)*${person}\\b`).test(text)) return false;
  if (/^(?:(?:por favor|quero|preciso de)\s+)?(?:atendente|humano)(?:\s+por favor)?$/.test(text)) return true;
  if (/^(?:(?:eu )?(?:quero|desejo|solicito|preciso de|gostaria de)\s+)?atendimento humano(?:\s+por favor)?$/.test(text)) return true;
  if (/^(?:por favor\s+)?alguem\s+(?:pode|poderia|consegue)\s+me atender(?:\s+por favor)?$/.test(text)) return true;
  return new RegExp(`\\b(?:falar|conversar)\\s+(?:diretamente\\s+)?com\\s+(?:(?:um|uma|o|a)\\s+)?${person}\\b`).test(text)
    || new RegExp(`\\b(?:chama|chame|chamar|chamem|quero|preciso|manda|mande|passa|passe|passar|transfere|transferir)\\s+(?:(?:um|uma|o|a|de|pra|para)\\s+)*${person}\\b`).test(text);
}

export type CustomerAttentionCandidate = { id: string; request_body: string | null };

export function customerAttentionSnapshot(candidates: CustomerAttentionCandidate[]) {
  const pending = new Set(candidates.filter(row => isExplicitHumanAttentionRequest(row.request_body)).map(row => row.id));
  return { count: pending.size, firstConversationId: pending.values().next().value ?? null };
}
