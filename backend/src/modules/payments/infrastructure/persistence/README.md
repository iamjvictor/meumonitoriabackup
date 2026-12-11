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
