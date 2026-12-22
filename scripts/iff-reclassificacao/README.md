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

### Matemática do IFF (22/12/2026)

Programa enviado pelo usuário em 22/12/2026 (5 áreas, 17 itens), caminho `Matemática > área (topic) > item (subtopic)`, `subsubtopic` vazio. Todas as questões de Matemática do IFF recebem um dos 17 itens; conteúdo que não aparece literalmente na lista vai para o item mais próximo com `aproximacao=sim` e justificativa individual; `revisão humana` só por impedimento real de leitura (figura/tabela ausente, texto truncado), sempre com sugestão de item.

- Exportação somente leitura (`SET TRANSACTION READ ONLY`): `npx tsx backend/src/scripts/export-iff-math.ts --out <export-matematica-iff.json>` (inclui as outras matérias do IFF só para conferir cadastro na matéria errada e o estado do monitor `Pré-IFF — Cursos Técnicos Integrados`).
- `iff_matematica_reclassificacao.py <programa.md> <export.json> <hipoteses.csv> <pasta>` valida as decisões da leitura integral (área/item só do catálogo, evidência literal do enunciado ou da alternativa, imagem verificada para aceitar, motivos individuais, aproximação justificada, sugestão em toda revisão) e gera `catalogo.csv`, `revisao.csv/json`, `contagens.json` (reconciliação + aproximações à parte + conferência de numeração por prova), `plano-aplicacao.json` e `amostra-cega/amostra-cega-qa1.{csv,json,sha256}`.
- Testes Python: `cd scripts/iff-reclassificacao && python3 -m unittest test_iff_matematica_reclassificacao test_iff_reclassificacao`
- Aplicação unificada (banco + monitor): `backend/src/scripts/reclassify-iff-math.ts`
  - Prévia somente leitura (padrão): `npx tsx src/scripts/reclassify-iff-math.ts --plan <plano-aplicacao.json>`
  - Aplicação (só após validação cega do QA 1 e aprovação do usuário), em transação única com snapshot prévio, trava otimista, recálculo do `content_hash`, criação apenas dos nós do catálogo que faltarem e um vínculo principal por cópia: `npx tsx src/scripts/reclassify-iff-math.ts --plan <plano-aplicacao.json> --apply --out <pasta-privada>`
  - Reversão idempotente (recusa se nós criados ganharam referências ou se algo mudou depois): `npx tsx src/scripts/reclassify-iff-math.ts --rollback <snapshot.json>`
- Testes de banco: `src/scripts/__tests__/reclassify-iff-math.database.test.ts` (rodam apenas em banco local descartável `mm_asaas_flow_test`).

### Língua Portuguesa do IFF (22/12/2026)

Mesmo fluxo da Matemática, com a lista de 4 áreas e 15 itens enviada pelo usuário em 22/12/2026 (spec `Specs/iff-portugues-reclassificacao-20261222.md`). Caminho `Língua Portuguesa → área (topic) → item (subtopic)`, `subsubtopic` vazio.

- Exportação somente leitura: `npx tsx backend/src/scripts/export-iff-portuguese.ts --out <export-portugues-iff.json>` (inclui as outras matérias do IFF só para conferir numeração e o monitor `Pré-IFF`).
- `iff_portugues_reclassificacao.py <spec.md> <export.json> <pasta-decisoes> <pasta-saida>` lê o catálogo direto das linhas "Apostila N" da spec e as decisões da leitura integral (`decisoes/d<ano>.py`). Recusa: item fora da lista, "Revisão gêneros e tipos textuais" usado sem questão, questão sem item, evidência que não seja trecho literal do enunciado ou de alternativa, justificativa genérica, curta ou repetida, aproximação sem "Aproximação:". Gera `catalogo.csv`, `revisao.csv/json`, `contagens.json`, `plano-aplicacao.json` e `amostra-cega/`.
- Testes Python: `cd scripts/iff-reclassificacao && python3 -m unittest test_iff_portugues_reclassificacao`
- Aplicação (banco + monitor): `backend/src/scripts/reclassify-iff-portuguese.ts`, com as mesmas garantias da Matemática (prévia `READ ONLY` por padrão, `--apply` só após QA 1 e aprovação do usuário, `--rollback <snapshot.json>`). Altera só `subject`, `topic`, `subtopic`, `subsubtopic`, `taxonomyPath` e `content_hash`; status, enunciado, alternativas, gabarito e imagens ficam intactos (coberto em teste).
- Testes de banco: `src/scripts/__tests__/reclassify-iff-portuguese.database.test.ts` (só em banco local descartável `mm_asaas_flow_test`).
- Convenção de consistência (validada pelo QA 1): denotação × conotação, linguagem literária × não literária e metalinguagem vão para `Funções/Tipos da linguagem`; figura nomeada no comando ou nas alternativas (ex.: "personificar") vai para `Figuras de linguagem`.
