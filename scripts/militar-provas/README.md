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
- Perfis: `ita` (um PDF por matéria + gabarito em grade, vestibulares 2008–2017), `ita_fase1` (Vestibular 2026/2027: PDF sem camada de texto → OCR local do macOS Vision via `ocr_local.py`; tudo marcado `ocr` para revisão), `eear` (cadernos CFS/EAGS em duas colunas, a)–d), gabarito impresso no caderno: "oficial" = definitivo, "provisório" = `gabarito_pendente` com `gabarito_provisorio`) e `espcex` (compilado com gabarito definitivo por modelo).
- Cadernos com vários códigos da mesma prova (EEAR): um código canônico por edição e modalidade; os demais ficam `versao_caderno: outro_codigo` / `status_dedup: outro_codigo`.
- `--ano-aplicacao "EDIÇÃO=ANO=evidência"` corrige o ano do inventário com evidência documental (ex.: CFS 1/2023 aplicado em 2022); fica em `ano_evidencia`.
- OCR: `pip install pyobjc-framework-Vision` no mesmo venv (só macOS, sem rede).
- Alternativas por geometria: cada pedaço vai para o marcador mais próximo na mesma coluna (fração empilhada vira `a/b`, expoente vira `^`).
- `qualidade`: `formula_linearizada`, `figura` (recorte PNG em `imagens/`), `cobertura_baixa` (<90% das palavras do caderno na faixa da questão), `texto_base_longo`, `gabarito_ausente`. Vão para revisão humana.
- Deduplicação (`dedup_provas.py`): sequências de 3 palavras do enunciado; ≥60% num item do banco = `existe_banco`; questão no QC ligada ao banco pelo `qc_evidencia_todas.csv` também. Prova com ≥50% casada numa mesma prova do banco: as demais com ≥30% contra essa prova também são duplicatas; as que sobram ficam com `dedup_criterio` para conferência. No QC mas fora do banco = `nova_com_qc` (entra como nova, com o código QC como evidência). Repetida entre provas do próprio staging (ex.: Português comum do EAGS) = `repetida_no_staging`.

## Perfis E4-3 (13/12/2026)

| Perfil | Provas | Fonte | Observação |
|---|---|---|---|
| `en` | CPAEN 2022/2025/2026 | oficial (SSPM, zip) | escaneada → OCR local por coluna; marcador perdido na coluna é completado pela página inteira; cores = versões (uma canônica por dia); matéria pela estrutura do edital (22 + 18); sem gabarito no acervo → `gabarito_pendente` |
| `ime` | IME 2018/20/21/24/26 | terceiro (prova oficial na íntegra) | 1ª fase (OCR quando escaneada; Mat 15, Fís 15, Quím 10) + Português/Inglês da 2ª fase (cloze lado a lado reordenado por coluna); discursivas só contadas; ano = aplicação (N-1) pela capa |
| `epcar` | EPCAR 2024 (CPCAR 2024) | terceiro | versão A; gabarito oficial da versão do caderno; 16 por matéria na ordem da capa |
| `efomm` | EFOMM 2024 | terceiro | escaneada (OCR); prova Azul; gabarito oficial definitivo da cor do caderno |
| `cn_comentada` | CPACN 2018 | terceiro (prova comentada) | só Português; gabarito do professor fica em `gabarito_terceiro` e a questão fica `gabarito_pendente` |
| `esa` | ESA 2010–2016 | terceiro (documento oficial "Solução das questões") | sem número no documento (número = ordem na matéria); letra da solução oficial = gabarito; 2008 (alternativas sem letra) e 2017/2018 (só a alternativa correta) sem questão aproveitável |

- OCR: cache privado em `<saida>/.ocr-cache` (0700/0600), chave = sha256 do PDF + página + recorte.
- `contas_staging.py`: contas por prova (versão canônica) × estrutura do edital da edição vinculada na base (`base-reclassificada-proposta.csv` com `origem=staging_e4`); sem estrutura, a linha diz por quê; assert de reconciliação com o staging.

### Ajustes da revisão QA 2 e da conferência E4 (E4-3.1)
- Flags novas de revisão: `materia_ausente` (matéria não lida no caderno), `ano_a_conferir` (EEAR sem evidência documental do ano, ex.: CFS 2/2023) e `alternativa_longa` (alternativa > 300 caracteres: texto de fora colado). No E1 viram `revisao_humana` com motivo legível.
- IME 2021: tabela de gabarito de línguas sem cabeçalho "Questão" agora é lida (37/37 com gabarito).
- Recortes: `recorte_questao` vai até a próxima questão (ou fim da coluna) e pega a sobra na coluna/página seguinte; folga lateral contra corte; figura em PDF de texto cresce até os rótulos encostados e toda questão com figura ganha também o recorte inteiro.
