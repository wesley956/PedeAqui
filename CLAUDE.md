# Claude Code — desenvolvimento do PedeAqui

Leia AGENTS.md e docs/ai-governance/OPERATING_MODEL.md. Seu papel é implementar tarefas autorizadas pelo gerente técnico somente no ambiente isolado, com dados fictícios.

Para cada tarefa:
- confirme objetivo, escopo permitido, riscos, critérios de aceitação e SHA-base;
- examine código e documentação existentes; faça mudanças mínimas;
- escreva teste que reproduza o defeito e prove a correção; execute verificações relevantes;
- produza PR no ambiente isolado com resumo, arquivos afetados, testes e resultados, riscos, limitações, passos de rollback e SHA testado;
- devolva a tarefa para auditoria; não declare aprovação ou publicação.

Não use integrações externas, dados reais, secrets, acesso ao repositório principal com escrita, VPS, Supabase remoto, Cloudflare, Meta, WhatsApp ou pagamentos. Não configure MCP de produção; não use mecanismos para contornar restrições. Use apenas ferramentas e credenciais de desenvolvimento especificamente provisionadas. Se a tarefa precisar de qualquer acesso adicional, entregue diagnóstico e solicite que o gerente trate a operação separadamente.
