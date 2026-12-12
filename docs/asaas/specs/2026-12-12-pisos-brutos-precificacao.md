# Pisos sobre o preço bruto de catálogo

## Regras

- Monitor guarda o preço mensal bruto em centavos. Anual corresponde a 12 mensalidades com 20% de desconto, arredondado ao centavo. São exigidos R$ 29,90 mensais e R$ 287,04 anuais para a plataforma. O professor usa o percentual cadastrado, com padrão de 50%.
- Curso guarda apenas o preço avulso anual. O professor recebe 70% na simulação de parceria. O valor mensal é uma equivalência de apresentação e nunca vira cobrança. O preço anual informado já é o preço de venda.
- O professor é arredondado ao centavo, com meio centavo para cima. A plataforma recebe o saldo aritmético do bruto. A cotação indica o menor bruto que satisfaz o piso após o arredondamento. A sugestão usa o arredondamento para cima da divisão do piso pela fração da plataforma, quando não configurada separadamente. Para curso, a sugestão anual é calculada a partir do piso anual.
- Combo é a oferta existente de curso mais somente a parte da plataforma no monitor. A parte total da plataforma inclui a comissão do curso e a parcela do monitor. O combo preserva os pisos individuais configurados e respeita o piso próprio quando configurado. A cotação mostra uma meta sugerida em separado. Para atingir uma meta diferente na oferta efetiva, é necessário ajustar um dos preços componentes.
- A conta de recebimento e o split financeiro continuam seguindo a configuração e os retornos do Asaas. O piso é sobre o bruto antes das taxas. O cálculo desta proposta não substitui o repasse cadastrado nem o valor líquido já liquidado.

## Configuração e pendência comercial

O PR em rascunho usa os pisos originais aprovados abaixo como padrão sem configuração. As reduções propostas continuam fora do PR.

| Produto | Piso mensal / anual da plataforma | Sugestão mensal / anual de venda |
| --- | --- | --- |
| Monitor com parceria padrão | 2990 / 28704 | 5980 / 57408 |
| Curso | 2697 / 25891 | 8990 / 86304 |
| Combo com monitor padrão | 3697 / 35491 | 11980 / 115008 (fórmula padrão); combo próprio = curso + acréscimo 50/50 (ex.: 86304 + 19200 = 105504) |

Valores em centavos. Pisos de curso e combo aprovados pelo usuário em 12/12/2026 (antes 7990/76704 e 9990/95904). O percentual real do monitor determina a sugestão. Curso e combo têm referência mensal e preço anual de venda.

| Variável opcional | Uso |
| --- | --- |
| `PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS` | Piso de plataforma mensal equivalente do curso. O anual é derivado por 9,6. |
| `PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS` | Piso de plataforma mensal equivalente do combo. O anual é derivado por 9,6. |
| `PRICING_COURSE_SUGGESTION_ANNUAL_CENTS` | Sugestão anual de venda do curso. Independente do piso. |
| `PRICING_COMBO_SUGGESTION_ANNUAL_CENTS` | Meta anual sugerida para o combo. O preço efetivo depende dos componentes. |

O schema de configuração rejeita overrides menores que os pisos originais. As sugestões são independentes e respeitam os mínimos da cotação. Alterar a meta de combo deixa intactos o preço efetivo da oferta e as partes calculadas dos dois itens.

A publicação exige política anual de curso. Se uma instalação fornecer uma política ausente explicitamente, o curso fica editável em rascunho e a publicação mostra a pendência `COURSE_PRICING_POLICY_REQUIRED`. Um curso já publicado não muda de preço sem política: a edição responde 409 `COURSE_PRICING_POLICY_REQUIRED` e nada é gravado. Nenhum preço pendente é ativado automaticamente. Cursos desativados permanecem desativados até publicação explícita. A prévia autenticada continua disponível para simulação e informa `policyConfigured`. Curso e combo ficam sem checkout comercial. Qualquer implementação futura de compra deve exigir o piso anual do curso, exigir também o piso anual do combo quando aplicável e revalidar o preço e os pisos dos componentes antes de criar a cobrança.

## Limites técnicos

O teto de entrada de catálogo é 100.000.000 centavos no monitor mensal e no componente anual do curso. O anual calculado do monitor nesse teto é 960.000.000 centavos. O checkout usa o mesmo cálculo da cotação e esse resultado cabe no `integer` dos pedidos e snapshots (até 2.147.483.647 centavos). Um preço legado acima do teto de entrada (gravado antes da validação ou direto no banco) recebe `CATALOG_PRICE_OUT_OF_RANGE` em todos os caminhos, nunca o erro de piso: compra (409), publicação de monitor (409), cotação e criação de turma patrocinada (409), prévia da oferta (409) e pendência de publicação do curso. O teto vale para preços informados; valores derivados não são recortados por ele.

| Valor | Origem | Máximo | Cabe em `integer` |
| --- | --- | --- | --- |
| Monitor mensal | entrada | 100.000.000 | ✓ |
| Monitor anual (×9,6) | derivado | 960.000.000 | ✓ |
| Curso anual | entrada | 100.000.000 | ✓ |
| Combo anual (curso + parte anual da plataforma no monitor) | derivado | 1.060.000.000 (professor do monitor a 0%) | ✓ |
| Total do lote patrocinado | derivado | validado contra 2.147.483.647 (`BATCH_AMOUNT_TOO_HIGH`) | ✓ |

Não há teto comercial além desses; nenhum foi criado. Com 40% de plataforma (professor 60%), R$ 74,74 passa no mensal (plataforma 2.990) mas falha no anual (71.750 → plataforma 28.700 < 28.704) e é recusado; R$ 74,75 gera anual 71.760 e plataforma 28.704, aceito na cotação e no checkout. O lote patrocinado valida o total, após multiplicar a parte da plataforma pelas vagas, antes de cotar ou cobrar. A referência pública do Checkout descreve `items[].value` sem publicar um teto monetário para esse fluxo. O valor no limite foi verificado até o adaptador com Asaas simulado. [Referência do Checkout Asaas](https://docs.asaas.com/reference/criar-novo-checkout)

## Contrato para o front

`GET /api/v1/pricing/quote?type=MONITOR|COURSE|COMBO&priceCents=N&monitorPriceCents=N`, com sessão de professor. Os campos de preço são opcionais e em centavos. `priceCents` é mensal no monitor e anual do curso em `COURSE` ou `COMBO`. `monitorPriceCents` só é aceito em `COMBO`, e é o bruto mensal do monitor. Preços omitidos usam sugestões quando disponíveis. O servidor lê o percentual da conta autenticada. A resposta `data` contém `type`, `monitorTeacherPercentage`, `courseTeacherPercentage`, `monthly`, `annual` e `isValid`.

Cada período contém `saleCents`, `teacherCents`, `platformCents`, `platformFloorCents`, `minimumSaleCents`, `suggestedSaleCents`, `policyConfigured` e `isValid`. Combo também traz `monitorPlatformCents`. Valores indisponíveis são `null`. `policyConfigured` indica que há piso próprio para aquele produto e período. Curso e combo validam seu preço de venda no anual, o único formato atual. Em uma oferta combo, o monitor também precisa atender aos dois períodos.

A prévia existente em `GET /api/v1/teachers/me/courses/:courseId/offer-preview` preserva os campos e adiciona `pricing`. Dados inválidos na cotação geram 422 `VALIDATION_ERROR`. Preço abaixo do piso gera 422 `PRICE_BELOW_PLATFORM_FLOOR` ao salvar e 409 na nova compra, na cotação de turma e na prévia da oferta. Publicar monitor legado abaixo do piso retorna 409. No curso, o motivo de preço entra nas pendências de `COURSE_PUBLISH_BLOCKED`.

## Compatibilidade e reversão

- Rascunhos persistidos ficam como estão. Monitores novos sem preço explícito preservam o padrão do banco. Cursos podem nascer como rascunho sem preço. Alterações de conteúdo em rascunhos legados continuam possíveis. Ao informar um preço ou publicar, aplicam-se os critérios do produto.
- Preço de curso já publicado pode ser editado isoladamente. A edição estrutural segue com a trava anterior.
- Oferta de curso/combo reaproveita o preview existente. A release não contém checkout comercial desses dois produtos. Permanecem o checkout Asaas direto do monitor e o checkout das turmas patrocinadas. A rota de simulação legada mantém seu valor de teste.
- Novas turmas patrocinadas e substituições de checkout pendente usam a parte da plataforma por vaga. Um lote anterior reapresentado pela mesma chave preserva o preço original. Contratos, renovações, eventos financeiros, preços já cobrados e repasses permanecem como estavam.
- Sem migração nem atualização em massa. Para reverter, reverta o PR e volte o binário. Preços cadastrados explicitamente após a mudança continuam no banco.
