# Reclassificação das questões do IFF pelo programa enviado

Scripts de apoio para reclassificar as questões do IFF por um programa (catálogo) dado. Eles **não alteram o banco**:

- `export_iff.mjs` exporta as questões de uma matéria do IFF em transação `BEGIN READ ONLY`. A URL do banco vem de `DBURL` e não é impressa.
- `iff_reclassificacao.py catalogo` lê o programa em Markdown (`##` área, `-` tópico, `  -` subtópico) e gera o catálogo CSV. O CSV traz o mapeamento para `subject/topic/subtopic/subsubtopic`.
- `iff_reclassificacao.py revisao` valida as hipóteses de classificação e gera `revisao.csv/json`, `contagens.json` e a amostra cega com hash. As validações:
  - tópico e subtópico só do catálogo;
  - evidência precisa ser trecho do enunciado;
  - uma hipótese por questão;
  - total reconciliado com o banco.

Regras de aceite, da skill de classificação pelo edital:
- tópico aceito só com confiança alta, sem ambiguidade e sem imagem;
- subtópico só com votos iguais nas duas ordens;
- programa de outra modalidade manda tudo para revisão humana.

Testes: `cd scripts/iff-reclassificacao && python3 -m unittest test_iff_reclassificacao`

Mapeamento (decisão do usuário, 19/12/2026): `subject = Ciências Naturais`, `topic = Física`, `subtopic = área do programa`, `subsubtopic = tópico do programa`. O item mais fino (ex.: MU) não cabe nos 4 níveis e fica só no arquivo de revisão. O programa enviado vale para todas as edições do Processo Seletivo – Cursos Técnicos.

`revisao` também gera `plano-aplicacao.json`, só com as questões aceitas e com o sha256 do plano. A aplicação é feita por `backend/src/scripts/reclassify-iff-physics.ts`:
- prévia somente leitura por padrão;
- `--apply` grava antes um snapshot e aplica numa transação com trava otimista, recalculando o `content_hash`; é idempotente;
- `--rollback <snapshot>` restaura.

Testes de banco: `src/scripts/__tests__/reclassify-iff-physics.database.test.ts`. Rodam só em banco cuja URL contém `mm_asaas_flow_test`. A aplicação só roda depois da QA e da aprovação do usuário.

### Aplicação aprovada após o QA 1

`python3 scripts/iff-reclassificacao/aprovacao_qa.py <pasta-do-relatório>`
gera o plano aprovado, com as 19 questões aceitas e as 10 confirmadas pelo QA 1.
Os resultados originais da revisão cega ficam preservados.

Com `DATABASE_URL` apontando para o ambiente pretendido, execute
`tsx backend/src/scripts/apply-iff-physics-monitor.ts --preview <plano-aprovado.json>`.
Confirme 29 questões elegíveis e 29 cópias no monitor. Antes de aplicar, faça e
verifique o backup de `question_bank_items`, `questions`, `question_topics`,
`monitor_topics`, `monitor_subtopics` e `monitor_subsubtopics`.

Use `--apply <plano-aprovado.json> <snapshot.json>` para gravar o banco e o
monitor na mesma transação. O snapshot contém dados do banco e deve ficar em
diretório privado. Rode outra prévia e confirme zero pendências nos dois locais.
`--rollback <plano-aprovado.json> <snapshot.json>` restaura os dados se eles
ainda corresponderem ao estado gravado pela aplicação.

### Química do IFF (20/12/2026)

- `iff_quimica_reclassificacao.py` lê o programa de Química (2 níveis abaixo de `Química`, cabendo inteiro nos 4 níveis do banco: `Ciências Naturais > Química > área > item`), valida motivos específicos nas questões fora do escopo e em revisão humana, garante proteção às 29 questões de Física já aplicadas e gera `catalogo-quimica-iff.csv`, `revisao.csv/json`, `contagens.json`, `plano-aplicacao.json` e `amostra-cega/amostra-cega-qa1.{csv,json,sha256}`.
- Testes Python: `cd scripts/iff-reclassificacao && python3 -m unittest test_iff_reclassificacao test_iff_quimica_reclassificacao`
- Aplicação unificada (banco + monitor `Pré-IFF — Cursos Técnicos Integrados`): `backend/src/scripts/reclassify-iff-chemistry.ts`
  - Prévia somente leitura (padrão): `npx tsx src/scripts/reclassify-iff-chemistry.ts --plan <plano-aplicacao.json>`
  - Aplicação em transação única (criando tópico `Química`/áreas/itens se ausentes, alinhando cópias e vínculo único principal em `question_topics`, com snapshot prévio e trava otimista): `npx tsx src/scripts/reclassify-iff-chemistry.ts --plan <plano-aplicacao.json> --apply --out <pasta-privada>`
  - Reversão idempotente: `npx tsx src/scripts/reclassify-iff-chemistry.ts --rollback <snapshot.json>`
- Testes de banco: `src/scripts/__tests__/reclassify-iff-chemistry.database.test.ts` (rodam apenas em banco local descartável `mm_asaas_flow_test`).
