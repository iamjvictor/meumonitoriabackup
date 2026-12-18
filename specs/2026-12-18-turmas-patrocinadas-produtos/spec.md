# Turmas patrocinadas por produto

## Diagnóstico na integração

- `/professor/turmas` já oferece criação, edição e arquivo de turmas por monitor, associação de alunos com vaga, histórico, cotação, checkout e recompra individual de vaga vencida. A seleção de turma na compra é opcional. A aba inferior carrega monitores próprios, turmas e lotes; usa o lote mais recente por e-mail para representar acesso, mesmo quando o lote está pendente. Isso pode ocultar um vencimento vigente. A recompra atual não envia turma.
- `MonitorClassController` e `MonitorClassRepository` verificam papel de professor e propriedade. A associação corrente é única por monitor e e-mail normalizado. Arquivar remove a associação corrente e desvincula lotes ainda não pagos sem revogar acesso. Uma vaga paga pode aguardar vínculo do aluno.
- `CreateSponsoredSeatBatchUseCase` aceita monitor próprio publicado, valida turma do mesmo monitor, calcula preço no servidor, exige o total esperado no checkout e usa chave idempotente e impressão da seleção. Monitor custa ao patrocinador 2.995 centavos por vaga/mês ou 28.752 por vaga/ano (parte da plataforma). Pix avulso; cartão mensal recorrente para o lote; cartão anual com pagamento à vista ou opção de parcelamento. O comprador é o professor e o fluxo não transfere split.
- `SponsoredSeatBatch`, membros, convite, resgate e projeção de acesso têm referências a monitor. O pagamento pode estender o período de uma vaga paga para o mesmo e-mail/monitor. A renovação automática está vinculada ao lote no provedor, e o cancelamento é do lote. A confirmação do checkout não equivale a pagamento em todos os modos.
- Cursos possuem checkout individual e `VideoCourseEnrollment`; a área do aluno exige curso publicado e matrícula ativa, não revogada e dentro da vigência. O preço de vitrine é 8.990/86.304 centavos e a parte da plataforma é 2.697/25.891. A tabela aprovada de 16/12 e o checkout individual comprovam Pix avulso, cartão mensal recorrente e cartão anual à vista ou até 12 parcelas para venda direta. O histórico e as specs consultados não definem preço nem métodos para o patrocínio de curso. Usar o monitor vinculado como identidade de curso concederia ou exibiria o produto errado.
- O checkout direto de curso filtra publicação, visibilidade e professor ativo. A compra patrocinada de monitor usa outra regra. O histórico de lotes atual filtra pelo professor e não filtra pelo ambiente, embora as notificações do gateway carreguem ambiente. O novo fluxo deve isolar dados operacionais por ambiente, com auditoria da transição dos lotes legados.

## Requisitos e fluxos

1. **Turmas e catálogo.** Na mesma tela, listar produtos próprios com tipo e nome, inclusive cursos sem turmas. A visão administrativa pode mostrar produtos próprios inelegíveis com motivo; o seletor de compra apresenta apenas elegíveis. Criar turma com nome válido e produto selecionado. Preservar renomear, arquivar e mover membros. Cada turma pertence a um produto; o agrupamento de produtos por aluno reúne suas vagas, sem fundir turmas ou conceder acesso.
2. **Nova compra.** Selecionar um produto elegível, turma daquele produto quando informada, plano, método de pagamento e destinatários. Normalizar e validar a lista no servidor. Exibir revisão com produto, turma, destinatários, preço unitário e total, vigência e indicação explícita de recorrência. Confirmar abre checkout; só eventos válidos do pagamento concedem direitos. Mudança na seleção invalida a cotação, e divergência de preço exige nova revisão.
3. **Visão de acesso.** Filtros por produto e turma, mais consulta por aluno. Exibir aluno ou e-mail, produto, turma, status e vencimento individual. Distinguir acesso vigente, futuro, pago aguardando vínculo, vencido, revogado e compra pendente. Usar o período da vaga e fonte de matrícula para cursos, sem escolher por data de criação ou por vencimento agregado do lote. Exibir compra pendente no histórico sem mascarar acesso pago. A visão cobre os acessos patrocinados deste professor; nenhuma listagem global de compras ou dados de terceiros.
4. **Renovação.** Selecionar alunos elegíveis dentro de um produto, mostrar vencimento atual e escopo da nova cobrança, cotar e confirmar. Seleção mista que exigiria mais de um produto ou turma deve ficar visível e ser resolvida antes do checkout. Usar períodos do produto correto e impedir nova recorrência sobre os mesmos beneficiários enquanto a anterior continuar ativa, conforme decisão comercial. Manter edição e cancelamento do lote em ações próprias, com o escopo integral explícito.
5. **Interface.** Em tablet, filtros e botões se reorganizam; informações de acesso e confirmação continuam legíveis e operáveis por teclado. Cobrir produtos, turmas e alunos vazios, carregamento parcial, erros de catálogo ou histórico, associação inválida, preço alterado e pagamento pendente. Evitar seleção ou cotação residual ao trocar de produto.
6. **Compatibilidade.** Manter as rotas/DTO legados de monitor. Proposta para o contrato novo: identificar produto por tipo e ID; manter chaves de turma e lote escopadas por professor, produto e ambiente; expor elegibilidade, vigência individual e ações com motivo. Derivar as regras no backend. Usar migração aditiva, com fechamento transacional das associações e testes em banco descartável. Preservar lotes, convites, valores contratados e processamento de eventos anteriores. A identificação de curso deve chegar até resgate, concessão e revogação; uma revogação só encerra o direito daquela origem e não encurta matrícula manual ou compra direta.

## Decisões em aberto

- **Curso patrocinado (decisão de 18/12):** R$ 26,97/mês ou R$ 258,91/ano por aluno, sem repasse e com os mesmos métodos do monitor. A elegibilidade adotada exige curso próprio, publicado, visível e professor ativo. A lista administrativa também mostra rascunhos e cursos ocultos. A lista comercial pública e o recebimento não bloqueiam o patrocínio, pois esta compra não gera repasse.
- **Renovação (decisão de 18/12):** o novo período soma ao fim da vaga paga vigente de cada aluno. Alunos com cobrança recorrente no cartão para o produto não podem ser selecionados, e a API deve validar a regra na cotação e no checkout. A primeira etapa limita cada seleção a uma turma de um monitor por confirmação. A mistura de turmas permanece em aberto.
- **Escopo das turmas:** uma turma por produto preserva o modelo existente. Se a intenção é que uma mesma turma conceda simultaneamente curso e monitor, confirmar a semântica e a cobrança em separado antes de ativar esse fluxo.

## Critérios de aceite

| Critério | Cenário automatizado |
| --- | --- |
| AC-01 | Professor A vê os próprios monitores e cursos; B e aluno não leem nem alteram turmas, lotes, membros ou dados de A. Falhas de propriedade não revelam dados. |
| AC-02 | Criar e consultar turma de monitor e de curso; rejeitar turma de produto diferente ou arquivada. Renomear, arquivar e mover conforme o comportamento legado. |
| AC-03 | Cotar somente produto elegível; rejeitar ID de terceiro, preço divergente e troca de escopo; validar preço e métodos aprovados em centavos com gateway falso. |
| AC-04 | Produto, classe, status e vencimento por aluno correspondem aos registros. Reproduzir lote pendente posterior à vaga vigente, vencimento no instante atual, período futuro e vaga paga não vinculada. |
| AC-05 | Revisão de renovação mostra destinatários, produto, turma, total, vigência e recorrência. Retry usa a mesma chave; pagamento falso estende o direito correto e estorno não encurta outra origem. |
| AC-06 | Testar vazio, erros e carregamento parcial em componentes; testar estrutura responsiva para tablet e navegação por teclado sem GUI interativa. |
| AC-07 | Banco local com serialização de confirmação, reenvio, arquivo e isolamento por ambiente; rotas legadas de monitor, preços e convites existentes continuam passando. |

## Sequência e QA

1. Abrir PR em rascunho com diagnóstico e critérios. QA revisa os casos e registra os resultados no PR.
2. Corrigir a projeção exibida no monitor e ampliar testes dos estados com dados legados. Nenhuma alteração comercial nesta etapa.
3. Implementar turmas e catálogo de cursos, schema aditivo, checkout, evento, convite, resgate e revogação. A vaga patrocinada é uma origem própria de acesso, consultada nas rotas de curso do aluno junto à matrícula avulsa. O estorno afeta a vaga correspondente; a matrícula avulsa continua válida. Cobrir banco local, Fastify por injeção e provedor falso.
4. Validar a seleção e a revisão por turma e produto, com Vitest e testes de integração. Sem compra real, deploy ou migração de banco compartilhado.

## Validação da renovação de monitor

O professor pode selecionar alunos da mesma turma e revisar monitor, turma, destinatários, vencimentos, plano, método e valor. O serviço bloqueia alunos de lotes recorrentes para o mesmo monitor no ambiente atual. A confirmação do pagamento calcula vigência por vaga e serializa pagamentos do mesmo monitor e ambiente antes de consultar períodos anteriores. O teste em PostgreSQL local cobre dois vencimentos distintos, reenvio do evento, isolamento por ambiente e cancelamento da recorrência. A suíte focada de frontend passou 50 testes e a seleção de backend passou 40 testes, com um cenário condicional ignorado.

## Entrega de curso

A migração preserva linhas antigas e exige exatamente um produto para cada turma, membro e lote. O professor pode filtrar aluno por nome ou e-mail nos seus produtos. Cursos inelegíveis ficam visíveis na administração com o patrocínio indisponível. A cota anual mantém Pix e cartão à vista ou parcelado; cartão mensal é recorrente. A tela aceita renovar os alunos da mesma turma juntos. Misturar turmas ou produtos na mesma cobrança segue fora desta etapa. O fluxo não depende de liberar a vitrine pública do curso.
