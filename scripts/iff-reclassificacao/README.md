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

A aplicação no banco é um passo separado: só depois da QA, com backup das classificações atuais e rollback.
