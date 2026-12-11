# Retorno após pausa antiga do WhatsApp Business

Incidente de 11/12/2026: novas solicitações de cardápio ficaram sem resposta porque
conversas mantinham `waiting_agent` de interações antigas pelo aplicativo Business.
O transporte continuava recebendo mensagens e entregando respostas em outras conversas.

A função já chamada pelo webhook agora também permite recuperar uma pausa do
Business quando uma **nova mensagem do cliente** é uma saudação ou pedido de
cardápio/menu. Exige inatividade da equipe pelo prazo `human_auto_close_minutes`
e `conversation_auto_close_enabled=true`. No Jack, o prazo existente é 60 minutos.
Nenhuma configuração foi alterada. Não há cron, envio retroativo ou atualização em lote.

São preservados atendimento `human`, atribuição a operador, solicitação explícita
de humano, fila manual do painel, pedido/draft ativo, envio pendente e resposta
recente da equipe. Origens desconhecidas permanecem com a equipe. A recuperação
técnica anterior continua disponível. A transição usa a mesma função canônica,
com bloqueio de linha, histórico e auditoria, e acesso exclusivo de `service_role`.

## Validação

`scripts/test-whatsapp-pause-recovery-postgres.mjs` executa 29 cenários em um
PostgreSQL local descartável, incluindo concorrência, repetição, isolamento entre
lojas, permissões e mensagens atrasadas. Usa `WPP_TEST_POSTGRES_BIN` e, opcionalmente,
`WPP_TEST_PG_MODULE`; nunca recebe URL de produção.

41 testes existentes de coexistência, pausa/handoff, horários e pré-abertura passaram.

## Publicação e rollback

Aplicar a migration `whatsapp_stale_business_pause_recovery` no banco usado pelo
webhook. A aplicação existente já chama esta RPC antes do roteamento, portanto a
correção no banco entra em vigor sem aguardar reinício da VPS.

Para reverter, reaplicar a definição e os grants preservados em
`supabase/migrations/20261112231738_safe_unanswered_bot_recovery.sql` em nova migration.
Isso restaura a política anterior para mensagens futuras. Transições já realizadas
permanecem auditadas; não retornar conversas em lote nem reenviar mensagens.

Fingerprint da função anterior em produção: `f7d88cf71fa80534bcc74c3151b043e2`.
Fingerprint das configurações do Jack antes da publicação: `6991584a1acf71f1c84c840866c7c4ad`.
