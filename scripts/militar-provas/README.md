# E4 — provas antigas para staging (fora do banco)

Extração local e determinística (PyMuPDF, sem modelo nem serviço externo). Enunciados só em arquivos 0600.

```bash
python3 -m venv /tmp/e4venv && /tmp/e4venv/bin/pip install pymupdf   # PyMuPDF é AGPL: uso interno em script offline
S=~/OpenBot/Shared/Specs/militar-20261212; R=$S/provas-antigas
/tmp/e4venv/bin/python -I scripts/militar-provas/extrair_provas.py --raiz $R --saida $R/extraidas \
  --grupo "ita:Vestibular ITA 2015" --grupo "espcex:ESPCEX 2020" --itens $S/itens.jsonl --qc-dir $S/qconcursos
/tmp/e4venv/bin/python -I -m unittest discover -s scripts/militar-provas -p 'test_*.py'
```

- Confere o sha256 do inventário e o ano da capa (ITA: "Vestibular N" = aplicação N-1; terceiros: ano de aplicação na capa).
- Por que não o pipeline do worker: a extração estruturada de questões usa OpenRouter (serviço externo), proibido para enunciados aqui. O texto do `pdf-parse` perde ligaduras do LaTeX ("afirmações" → "armações"); o PyMuPDF preserva e permite geometria.
- Perfis: `ita` (um PDF por matéria + gabarito em grade, vestibulares 2008–2017) e `espcex` (compilado com gabarito definitivo por modelo).
- Alternativas por geometria: cada pedaço vai para o marcador mais próximo na mesma coluna (fração empilhada vira `a/b`, expoente vira `^`).
- `qualidade`: `formula_linearizada`, `figura` (recorte PNG em `imagens/`), `cobertura_baixa` (<90% das palavras do caderno na faixa da questão), `texto_base_longo`, `gabarito_ausente`. Vão para revisão humana.
- Deduplicação (`dedup_provas.py`): sequências de 3 palavras do enunciado; ≥60% num item do banco = `existe_banco`; questão no QC ligada ao banco pelo `qc_evidencia_todas.csv` também. Prova com ≥50% casada numa mesma prova do banco: as demais com ≥30% contra essa prova também são duplicatas; as que sobram ficam com `dedup_criterio` para conferência. No QC mas fora do banco = `nova_com_qc`.
