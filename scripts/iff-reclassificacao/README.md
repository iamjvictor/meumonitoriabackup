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
