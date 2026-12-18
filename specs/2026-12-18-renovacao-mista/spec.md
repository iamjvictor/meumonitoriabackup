# Renovação com alunos de turmas e produtos diferentes

Decisão do Tech Lead (18/12/2026), a partir do pedido do usuário: uma renovação só, com o preço de cada aluno calculado pelo produto que ele tem.

## Modelo
- `sponsored_renewal_orders`: um pedido com o total, um checkout Asaas e `external_reference` próprio.
- Um lote filho (`sponsored_seat_batches.renewal_order_id`) por (turma, produto), com o preço do produto. Relatórios e lista de alunos seguem por lote.
- Migração aditiva `20261218120000_sponsored_renewal_orders`: tabela nova e coluna opcional. Nenhum dado existente muda.

## Regras
- Seleção mista: pelo menos 2 grupos (turma/produto), até 20 grupos e 100 alunos.
- Preço por aluno: monitor pela tabela padrão do patrocínio (R$ 29,95/mês, R$ 287,52/ano) e curso por R$ 26,97/mês ou R$ 258,91/ano. Mesmo período para todos.
- O novo período começa no vencimento individual do aluno naquele produto, ou no pagamento se já venceu.
- Pagamento: Pix (mensal ou anual) ou cartão anual à vista ou em até 12x. Cartão mensal recorrente só vale para um único produto e turma (fluxo de lote existente) e é recusado com `MIXED_RECURRING_CARD_NOT_ALLOWED`.
- Aluno com cartão recorrente ativo no produto continua bloqueado (`SPONSORED_RECURRING_BENEFICIARY`).
- Idempotência: `Idempotency-Key` por pedido (fingerprint da seleção). O webhook usa o pedido pago (`paid_at`) e o bloqueio da linha, para que cada aluno seja estendido uma vez.
- Webhook: `CHECKOUT_PAID` ou `PAYMENT_CONFIRMED/RECEIVED` do pedido ativam todos os filhos numa transação. Falha no meio desfaz tudo; a reentrega conclui. Estorno e chargeback revogam todos os alunos do pedido.
- Lotes filhos não são editáveis pelo fluxo de lote avulso.

## API
- `POST /api/v1/payments/teacher-sponsored-renewals/quote` `{ interval, groups: [{ monitorId|courseId, classId?, beneficiaryEmails }] }` → por aluno: produto, vencimento atual, novo vencimento e valor; subtotais por grupo, total e `allowedBillingTypes`.
- `POST /api/v1/payments/teacher-sponsored-renewals` (+ `billingType`, `expectedTotalAmountCents`, header `Idempotency-Key`) → `{ orderId, amountCents, checkoutUrl }`.

## Critérios de aceite
- AC-01: cálculo misto (monitor+curso, mensal e anual) correto por aluno e no total — `sponsored-renewal-quote.test.ts`.
- AC-02: uma cobrança com o total e um item por grupo; cartão mensal misto recusado; recorrente bloqueado; idempotência — `create-sponsored-renewal-order.test.ts`.
- AC-03: API com seleção mista, extensão individual, webhook atômico, repetido sem dupla extensão, falha parcial sem filhos pela metade, estorno, isolamento — `sponsored-renewal-order.database.test.ts`.
- AC-04: o front mostra por aluno produto, vencimento atual, novo vencimento e valor, e o total geral correto.
