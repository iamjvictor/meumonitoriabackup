# Pisos sobre o preço bruto de catálogo

## Regras

- Monitor guarda o preço mensal bruto em centavos. Anual corresponde a 12 mensalidades com 20% de desconto, arredondado ao centavo. São exigidos R$ 29,90 mensais e R$ 287,04 anuais para a plataforma. O professor usa o percentual cadastrado, com padrão de 50%.
- Curso guarda apenas o preço avulso anual. O professor recebe 70% na simulação de parceria. O valor mensal é uma equivalência de apresentação e nunca vira cobrança. O preço anual informado já é o preço de venda.
- O professor é arredondado ao centavo, com meio centavo para cima. A plataforma recebe o saldo aritmético do bruto. A cotação indica o menor bruto que satisfaz o piso após o arredondamento. A sugestão usa o arredondamento para cima da divisão do piso pela fração da plataforma, quando não configurada separadamente. Para curso, a sugestão anual é calculada a partir do piso anual.
- Combo é a oferta existente de curso mais somente a parte da plataforma no monitor. A parte total da plataforma inclui a comissão do curso e a parcela do monitor. O combo preserva os pisos individuais configurados e respeita o piso próprio quando configurado. A cotação mostra uma meta sugerida em separado. Para atingir uma meta diferente na oferta efetiva, é necessário ajustar um dos preços componentes.
- A conta de recebimento e o split financeiro continuam seguindo a configuração e os retornos do Asaas. O piso é sobre o bruto antes das taxas. O cálculo desta proposta não substitui o repasse cadastrado nem o valor líquido já liquidado.

## Configuração e pendência comercial

Os números anteriores de curso e combo só aparecem como cenários de teste. A política de produção para esses produtos aguarda a definição dos novos pisos.

| Variável opcional | Uso |
| --- | --- |
| `PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS` | Piso de plataforma mensal equivalente do curso. O anual é derivado por 9,6. |
| `PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS` | Piso de plataforma mensal equivalente do combo. O anual é derivado por 9,6. |
| `PRICING_COURSE_SUGGESTION_ANNUAL_CENTS` | Sugestão anual de venda do curso. Independente do piso. |
| `PRICING_COMBO_SUGGESTION_ANNUAL_CENTS` | Meta anual sugerida para o combo. O preço efetivo depende dos componentes. |

Sem variáveis de piso de curso/combo, suas validações novas de piso próprio ficam desativadas. O preço positivo continua obrigatório e o piso de monitor continua valendo. A cotação explicita a ausência de política. Exemplo de composição para discutir as metas, sem ativá-las: curso a R$ 800 mais R$ 287,04 de plataforma no monitor a 50% dá R$ 1.087,04. Para chegar a R$ 1.199,00 mantendo esse monitor, o curso precisaria custar R$ 911,96.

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
