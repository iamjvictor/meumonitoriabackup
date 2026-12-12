# Payments persistence

Esta camada será implementada na Fase 2, depois que os contratos Asaas e o fluxo
de checkout estiverem definidos. A Fase 1 deixa o schema Prisma, a migration e
as invariantes financeiras prontas sem acoplar o domínio a queries de checkout.

## Repasse no checkout direto

Em `ASAAS_ENV=production`, a compra direta de monitor exige a revisão mais nova da
conta do professor em `PRODUCTION`, status `APPROVED`, situação geral aprovada
quando informada, carteira preenchida e percentual positivo de até 100%. O erro
`409 TEACHER_PAYOUT_UNAVAILABLE` vem antes da criação de pedido, assinatura
local, chave de idempotência ou cobrança. A opção `allowPublishWithoutPaymentAccount`
continua sendo exclusiva da publicação.

A carteira é revalidada na transação que reserva o pedido. A idempotência dos
novos checkouts é separada por ambiente. Registros antigos só podem ser usados
no ambiente do pedido, e um checkout antigo de produção gravado com
`splitPolicy: NONE` não é reapresentado pela API. Em sandbox, o checkout sem
split continua disponível para ensaios. Vagas patrocinadas continuam cobrando
somente a parte da plataforma, conforme seu preço contratado.

Cartão mensal inicia a recorrência com o split. Pix mensal e planos anuais
fazem uma nova compra ao renovar, passando pela mesma trava. O cartão anual pode
parcelar a primeira compra, sem criar uma renovação automática. A API de
assinatura separa as consultas e o cancelamento de cada ambiente.

A trava vale para criação e reapresentação de links na API. O Asaas gera as
cobranças de assinaturas já abertas e pode retomar a recorrência sem split
depois de um bloqueio por divergência. Um webhook recebido depois desse fato
não impede a cobrança. Antes de liberar produção, auditar os links pendentes
com `splitPolicy: NONE` e as assinaturas legadas ou com split desativado, e
regularizar as que ainda podem cobrar com a Infra. Nenhum contrato existente
é cancelado ou alterado automaticamente por esta mudança.

- [Checkout com Split de Pagamento](https://docs.asaas.com/docs/checkout-com-split-de-pagamento)
- [Fluxo de bloqueio de assinatura por divergência de Split](https://docs.asaas.com/docs/fluxo-de-bloqueio-de-assinatura-por-diverg%C3%AAncia-de-split)

## Isolamento da operação Asaas

- `payment-webhooks-recovery` (agendado e worker BullMQ) trabalha na inbox do
  `ASAAS_ENV` do processo. Listagem, reserva e mudança de estado exigem o mesmo
  ambiente. Uma tarefa com o ID de outro ambiente é ignorada.
- `payment-account-webhooks-sync` limita a recuperação de criações pendentes,
  a reserva e as atualizações de contas de recebimento ao mesmo ambiente.
  Os dois jobs agendados têm uma trava independente por ambiente.
- A entrada HTTP exige o token do ambiente e recusa com 403 um ambiente
  declarado diferente ou uma conta vinculada a outro ambiente. Quando o evento
  chega sem ambiente e sem conta vinculada, a origem é autenticada pelo token.
  Use tokens distintos para sandbox e produção.
- A aplicação do evento cruza pedidos, assinaturas, cobranças e splits dentro
  do ambiente do evento. Se sandbox e produção disputarem a mesma projeção
  legada de acesso de aluno, a projeção de produção prevalece.
- A reconciliação de e-mails cruza evento, pedido, assinatura, cobrança e outbox
  no ambiente configurado. Os scripts manuais do Asaas exigem produção, assim
  como a vinculação de assinaturas legadas ainda sem ponte de pagamento. O painel
  financeiro usa conta, credencial e cliente Asaas do ambiente do processo.
- A chave de checkout é reservada antes da criação do pedido, na mesma
  transação. Requisições concorrentes com o mesmo conteúdo recebem
  `409 CHECKOUT_PENDING` enquanto a reserva está em andamento. Uma repetição
  após a conclusão pode receber o link já existente. A mesma chave com outro
  conteúdo continua sendo recusada.
