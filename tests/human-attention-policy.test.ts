import { describe, expect, it } from "vitest";
import { customerAttentionSnapshot, isExplicitHumanAttentionRequest } from "@/server/conversations/human-attention-policy";

describe("real customer requests for a person", () => {
  it.each(["3", "atendente", "humano", "Quero falar com uma pessoa", "Pode me passar para um atendente?", "falar com o restaurante", "me chama um atendente", "preciso falar com alguém", "Não quero robô, quero falar com uma pessoa", "Quero atendimento humano", "Preciso de atendimento humano", "Atendimento humano por favor", "Alguém pode me atender?"])("accepts %s", body => {
    expect(isExplicitHumanAttentionRequest(body)).toBe(true);
  });
  it.each(["chuva do carai", "Vcs estão atendendo devido à chuva?", "Onde vocês se localiza", "Não tem fim", "Boa noite", "Me manda o cardápio", "3 pizzas", "O atendente me disse que abre às 19", "Não quero falar com uma pessoa", "Não preciso de um atendente", "Não quero atendimento humano", "Meu pedido está atrasado", "ajuda"])("does not invent a human request from %s", body => {
    expect(isExplicitHumanAttentionRequest(body)).toBe(false);
  });
  it("selects the oldest actual request rather than the first technical pause", () => {
    expect(customerAttentionSnapshot([
      { id: "technical", request_body: "Onde vocês se localiza" },
      { id: "person-a", request_body: "3" },
      { id: "person-a", request_body: "Quero falar com uma pessoa" },
      { id: "person-b", request_body: "Quero falar com atendente" },
    ])).toEqual({ count: 2, firstConversationId: "person-a" });
  });
});
