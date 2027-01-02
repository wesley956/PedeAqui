# Operação ChatGPT + Claude Code

Proposta preparada em 02/01/2027. Não ativada.

## Estado verificado
O repositório principal possui CI, homologação de navegador, testes de isolamento, PDV, impressão e segurança de deploy. A branch principal tem proteção indicada pela API e check validate; os detalhes completos e os controles de ambiente ainda precisam de verificação. A CI de PRs contém passos de verificação remota que referenciam credenciais privilegiadas. O deploy da VPS é acionado pela CI de push bem-sucedido na main. Consequência: **não conceder escrita ao Claude no repositório principal nem executar workflow Claude nele** antes de isolar credenciais e validar proteção efetiva. O código de produção e os workflows existentes permanecem intactos.

## Topologia inicial
- Principal: mantenedor/gerente controla código aceito, CI confiável, produção e releases.
- Laboratório separado: cópia saneada do código aprovado (sem histórico não revisado, artefatos, logs, credenciais, ambientes ou workflows operacionais), sem acesso a recursos reais. Preferir repositório privado independente se disponível sem custos extras. Permissões só nesse laboratório, instalação Claude selecionando apenas esse repositório. Nunca usar token amplo da conta.
- GitHub como fila: tarefas e resultados com SHA-base e referências cruzadas. Somente conteúdo não sensível. O gerente registra tarefas autorizadas no laboratório e revisa PRs. Após aprovação, o gerente importa seletivamente patch revisado para branch no principal; nunca sincronização automática em direção à produção.

## Fluxo
1. Triagem: P0 indisponibilidade/segurança; P1 regressões de pedidos, PDV, impressão, pagamentos e WhatsApp; P2 testes e prevenção; P3 experiência; P4 self-service.
2. Gerente define escopo, testes, critérios, exclusões, severidade e base; uma tarefa ativa inicialmente.
3. Executor implementa e entrega PR no laboratório; reporta SHA e evidências.
4. Gerente revisa diff completo, dependências, segurança, contratos, testes e evidências; revisões devem apontar arquivo e linha; solicite correções na mesma tarefa. Nunca confiar só no relato do agente.
5. Importação seletiva somente após auditoria, em branch do principal. Revalidar o SHA importado e CI. Não importar workflow, segredo, configuração de operação ou script de infra sem revisão específica.
6. Release é etapa distinta: verificar autorização, backup/restauração, migrações, risco de rollout, reversão e saúde; merge na main é potencial deploy e não deve ser tratado como revisão. Preservar configurações dos restaurantes; nenhuma alteração de produção autorizada por este documento.

## Critérios de qualidade
Node 22; instalação usada na CI: npm install --legacy-peer-deps --no-audit --no-fund. Em ambiente isolado, sem segredos reais: npm run db:drift; npm run check:routes; npm run lint; npm run typecheck; npm test; npm run test:public-ux; npm run test:e2e (três passagens quando aplicável); npm run build. Use dados sintéticos. Execute homologação de navegador e testes de isolamento, PDV, impressão e deploy conforme o módulo afetado; para infraestrutura, leitura e mocks apenas. Use docs/OMNICHANNEL_RELEASE_GATES.md, docs/WHATSAPP_RELEASE_CHECKLIST.md, docs/DISASTER_RECOVERY_RUNBOOK.md e docs/PROJECT_INDEX.md como referências existentes. Nunca dispensar testes silenciosamente.

## Comunicação e acompanhamento
Estados: triagem → especificado → execução → revisão → correções → aprovado tecnicamente → aguardando autorização de release → encerrado. Registre cada transição no GitHub quando apropriado. A automação do gerente deve observar PRs e issues autorizadas, checks e bloqueios; não autoaprovar, não acionar Claude antes de validar identidade do remetente, autorização, custos e isolamento; nunca repetir disparos automaticamente. Relatar somente decisões acionáveis e não duplicar o acompanhamento semanal de inteligência.

## Pré-requisitos de ativação (ainda pendentes)
- Confirmar plano Claude, limites e modalidade de autenticação com Wesley; não presumir inclusão nem ativar cobrança por API.
- Criar laboratório isolado e verificar exatamente quais arquivos e históricos serão enviados; não transportar segredos nem workflows de produção.
- Validar proteção de main, bypass, permissões dos tokens e ambientes; segregar CI de PRs de todas as credenciais de produção (inclusive em scripts invocados indiretamente), reservar verificações reais para contexto confiável aprovado. A mudança no principal exige janela/autoridade própria.
- Instalar app oficial Claude somente no laboratório e configurar autenticação dele por canal seguro; nunca colar token em chat, issue ou código. Desativar uso extra/overage se aplicável e verificar limite de gasto.
- Revisar template inativo, fixar ação por SHA de release verificado, validar rejeição de autores não autorizados e ausência de segredos/prod. Um teste de fumaça sem alterações de aplicação precede tarefas reais.
- Confirmar que comentários do gerente chegam com identidade permitida, verificar execução única, tempo e consumo. Se a identidade não for aceita, não liberar bots indiscriminadamente.
- Kill switch: desabilitar workflow, remover autorização/credencial Claude do laboratório e suspender disparos. Preservar produção.

Referências oficiais: https://github.com/anthropics/claude-code-action/blob/main/docs/setup.md ; https://github.com/anthropics/claude-code-action/blob/main/docs/security.md ; https://github.com/anthropics/claude-code-action/blob/main/docs/faq.md .
