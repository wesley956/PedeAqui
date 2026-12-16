# Faixa de solicitações de atendimento

Regra confirmada pelo usuário em 11/12/2026: mostrar somente clientes que pediram
uma pessoa e ainda não receberam resposta da equipe.

O alerta antigo contava toda conversa `waiting_agent`: 140 no diagnóstico do Jack,
132 sem marcador de pedido humano. Também havia marcadores incorretos causados por
duas mensagens não compreendidas pelo robô.

A consulta nova é uma projeção somente leitura por organização e unidade. Exige
fila não assumida e uma mensagem real do cliente solicitando pessoa, posterior à
última resposta da equipe. O marcador explícito permite validar a opção 3 do menu. Uma resposta enviada pela equipe
pelo painel ou pelo Business atende a solicitação. Mensagem do robô, notificação,
falha de envio e envio ainda pendente não atendem a solicitação.

Solicitações antigas realmente não respondidas continuam pendentes; não existe
corte arbitrário por data nem alteração ou exclusão do histórico. Novas mensagens
comuns após uma resposta não reativam uma solicitação já atendida. Um novo pedido
explícito para falar com uma pessoa reativa o alerta, mesmo sem marcador legado. A faixa passa a
dizer “solicitações de atendimento pendentes”, sem afirmar que todas as pessoas
estão aguardando ao vivo.

Falha de entendimento continua encaminhando a conversa à equipe, mas não registra
que o cliente pediu atendente. Pausas técnicas continuam visíveis na Inbox.

Validação: 16 cenários de PostgreSQL local descartável em
`scripts/test-customer-attention-postgres.mjs`; testes de linguagem, integração do
serviço/API e fallback; suíte completa com 3.248 testes aprovados e 6 ignorados.
Typecheck, ESLint e drift local aprovados.

Publicação: aplicar a migration aditiva antes do aplicativo que chama a RPC nova.
A função usa `security invoker`, caminho de busca vazio e execução exclusiva de
`service_role`. As configurações dos restaurantes permanecem intactas.

Rollback: restaurar a imagem anterior com o procedimento existente da VPS.
A função aditiva pode permanecer sem uso; removê-la somente depois de confirmar
que nenhum aplicativo publicado ainda depende dela. Nenhuma conversa precisa ser
restaurada ou modificada.

A consulta final usa busca indexada por conversa pendente e prefiltragem simples de texto.
Na medição em produção, o plano passou de 685 ms para 65,5 ms sem alterar o resultado.
