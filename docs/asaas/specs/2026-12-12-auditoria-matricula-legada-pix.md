# Matrícula legada removida e compra anual por Pix

## Decisão

O PR #29 corrige os próximos eventos. Não reconstitui matrículas removidas antes da correção. O checkout consulta a assinatura vigente. O chat consulta a projeção de acesso. Por isso, um aluno pode receber 409 na recompra e 403 ao abrir o chat.

Não fazer escrita automática ao consultar acesso ou tentar comprar. Um pedido confirmado sozinho não prova direito vigente. A assinatura, o período efetivamente pago, o ambiente e os estornos devem concordar. Uma escrita durante a leitura ainda ficaria sujeita a corrida com webhooks e a divergência entre as duas projeções e o cache. Uma autorização de acesso diretamente pelo pagamento também exigiria alinhar todos os leitores de acesso, com regra explícita de revogação e testes de concorrência. Esta entrega preserva a decisão vigente do checkout e do chat.

## Etapa 1 — lista para revisão

Use [a consulta de auditoria](../../../backend/src/scripts/sql/audit-removed-paid-enrollments.sql) em Postgres local ou, após autorização específica, com acesso somente leitura e um ambiente explícito:

```sh
psql -X -v payments_env=SANDBOX -f backend/src/scripts/sql/audit-removed-paid-enrollments.sql
```

A consulta lista matrículas `REMOVED` com vínculo Asaas do próprio ambiente e item/assinatura `ACTIVE` de pedido `PAYMENT_CONFIRMED` vigente para o mesmo aluno e monitor. Traz IDs internos das duas compras, a janela paga e a cobrança confirmada que sustenta essa janela, quando ela existe. A janela corroborada é a interseção dos períodos da assinatura e da cobrança. Exclui linhas sem vínculo Asaas confiável, períodos vencidos e assinaturas revogadas. Retorna uma linha por item candidato.

- `CANDIDATE_FOR_APPROVAL` identifica um candidato único e com cobrança confirmada, sem reversão posterior detectada pelos critérios da consulta.
- `REVIEW_SAME_SUBSCRIPTION_REVERSAL` indica estorno, estorno parcial ou contestação na própria assinatura. Suspender a correção até conciliar com o Asaas.
- `REVIEW_LATER_DISTINCT_REVERSAL` indica que uma compra posterior, de outro pedido para o mesmo aluno e monitor, foi revertida. O estorno pode explicar a matrícula removida sem afetar o pagamento anterior. Confirmar qual pedido e qual cobrança foram atingidos antes de aprovar a correção. O caso relatado pelo QA pode cair nessa classe, dependendo da ordem das compras.
- `REVIEW_MISSING_CHARGE_PROOF`, `REVIEW_MULTIPLE_PAID_ITEMS` e `REVIEW_ALREADY_LINKED` pedem verificação quando falta cobrança corroborante, há mais de um item vigente ou a matrícula já aponta para o item vigente.

**A lista é para revisão.** A consulta registra a situação local no instante da leitura. Um webhook atrasado, um estorno recém-solicitado, um pagamento legado sem janela de serviço gravada ou um vínculo inconsistente exigem validação adicional. Nenhuma lista do banco compartilhado foi gerada nesta entrega.

## Etapa 2 — proposta sujeita a aprovação

Para IDs aprovados individualmente, em transação, adquirir a trava do par aluno e monitor usada pelo webhook, revalidar a classificação, o estado da matrícula e os IDs do pedido/cobrança. Abortar se uma alteração posterior mudar o caso. Quando houver confirmação, reprojetar as duas linhas de acesso pelo período da compra sobrevivente, sem tocar nos estados financeiros, e registrar valores anterior e posterior para auditoria. Invalidar o cache do aluno após o commit. Executar em lotes pequenos com conferência read-only antes e depois. Para desfazer um reparo aprovado, usar a auditoria para restaurar a projeção anterior somente se nenhuma atualização legítima tiver ocorrido depois. Não há rotina de escrita neste PR.

## Pix anual

Pix anual comprovado pelo fingerprint do pedido tem cobrança avulsa. A API responde `409 PIX_ANNUAL_NOT_RECURRING` e explica que não há renovação automática. Preserva o período pago, sem chamar o Asaas, iniciar cancelamento ou solicitar estorno. Cartão e casos sem vínculo externo comprovado mantêm os tratamentos anteriores. Pix mensal conserva o tratamento específico da release. [Checkout para Pix](https://docs.asaas.com/docs/checkout-para-pix).
