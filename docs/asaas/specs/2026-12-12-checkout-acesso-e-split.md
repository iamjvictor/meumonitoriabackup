# Acesso após estorno e split por cobrança

Base `release/20261207` em `f036443`. Cenários 15 e 16 do relatório de QA de 12/12/2026.

## Decisões e aceite

- **AC1 — Acesso que já foi pago.** A matrícula e a assinatura de acesso têm uma única linha por aluno e monitor. Antes de encurtar ou revogar a linha ligada ao item atingido pelo webhook, procure outro item financeiro do mesmo aluno, monitor e ambiente que cubra o instante do evento. Quando necessário, vincule as projeções ao item com o vencimento mais distante. Em produção, uma compra legada ainda vigente também pode sustentar a matrícula. As vagas patrocinadas têm sua própria fonte de acesso. Cancelar a renovação preserva o período já pago. Estornar a última fonte de acesso continua removendo a matrícula. A operação ocorre na mesma transação do webhook, com a trava já usada pelas confirmações nesse par aluno/monitor. Eventos de sandbox só alteram linhas vinculadas à assinatura sandbox atingida.
- **AC2 — Compra repetida.** Uma nova intenção de checkout direto recebe `409 SUBSCRIPTION_ALREADY_ACTIVE` se já houver acesso pago vigente. Isso evita uma nova cobrança e dois calendários de renovação. Trocar ou estender plano exigiria uma decisão de preço e transição de cobrança. A reserva verifica de novo sob a mesma trava da ativação e a transação reverte a chave se já houver acesso. Uma repetição idempotente de checkout já criado pode devolver o mesmo link. Um link emitido antes da vigência da compra continua sujeito ao Asaas.
- **AC3 — Um repasse real por destino/identidade na cobrança.** Só persista splits identificados pelo Asaas. Use o total informado pelo provedor ou, para percentual sem total, o valor líquido conhecido da cobrança. Vincule pelo ID do split e use a carteira para completar uma linha que ainda não tinha ID. Um evento de confirmação repetido não rebaixa um split liquidado a pendente. Alterações de status se serializam na trava da cobrança. Ocorrências genuínas de repasse em análise continuam pendentes até informação conclusiva do Asaas. [Checkout com split](https://docs.asaas.com/docs/checkout-com-split-de-pagamento), [Estados do split](https://docs.asaas.com/docs/split-de-pagamentos).
- **AC4 — Dados anteriores.** Sem migração ou regravação de histórico. Linhas legadas sem ID de split nem carteira ficam preservadas para auditoria e saem do detalhe de assinatura e das consultas de repasse. O e-mail de venda usa o valor observado ou a estimativa pelo líquido. Se o valor líquido estiver indisponível, indica que o valor aguarda informação do Asaas.

## Riscos e reversão

- Eventos de liquidação conseguem vincular um novo ID quando trazem o snapshot do split junto à cobrança. Sem vínculo nem snapshot suficiente, aguardam correlação. Se o Asaas não fornecer informação que identifique o split, revise o evento e a consulta do provedor; não se deve supor valor nem marcar repasse liquidado.
- A série de testes cobre a janela de validade de compras existentes, mas este ajuste não cancela checkouts já entregues e não impede que duas intenções distintas abertas antes da primeira confirmação sejam pagas. O tratamento de estornos continua necessário.
- Reverter o commit e publicar o binário anterior restaura os contratos de API antigos. Nenhuma migração precisa ser revertida. As projeções já corrigidas e os splits já registrados por eventos continuam no banco. Evite reprocessar eventos para recriar linhas estimadas.

## Verificação

Testes com Postgres descartável e Asaas simulado: estorno/cancelamento com compra sobreposta, estorno sem compra restante, recompra e replay de checkout, valor sobre o líquido, ausência de split provisório, preservação de status liquidado e exibição dos dados legados.
