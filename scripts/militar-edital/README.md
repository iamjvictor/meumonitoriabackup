# Reclassificação de tópicos pelo edital (parte C) — ESA, EsPCEx e Marinha

Só dados e modelo locais (Apple FoundationModels, sessão nova por etapa e por questão, greedy). Nenhum enunciado sai do Mac.
Dados privados ficam em `$MILITAR_SPEC_DIR/escala/` (0600), nunca no repositório.

Fluxo: `preparar_lote.py` → `classificar.swift` (saída bruta) → `montar_proposta.py N` → QA 2 (avaliação cega).

Etapas por questão: 1) habilidade + conteúdo cobrado; 2) **guarda "fora do programa"** (disciplina do edital, `FORA_DO_PROGRAMA` ou `ABSTER`);
3) linha do programa da disciplina (≤60 opções, sem filtro lexical); 4) **verificação independente** da linha (`cobra` SIM/NAO + conteúdo citado + justificativa).
`escala_lib.decide` abstém se: imagem/limite, fora do programa, conflito de idioma (inglês ≥0,8 e disciplina ≠ Inglês), verificação ≠ SIM,
ou justificativa que não cita conteúdo presente na questão e na linha do programa. Todo caminho vem literalmente do CSV do edital (`linha_edital = arquivo:registro`, cabeçalho = 1).

Vínculo (provisório, até o `vinculo-prova-edital.csv`): escola + ano exatos — CN 2022–25 (CPACN), EN 2022–25 (CPAEN), EAM 2023–25 (CPAEAM), EsPCEx 2026, ESA 2026 área Geral (CFGS 2027).
Sem vínculo: CIAGA/CFN (edital 2027, sem prova do mesmo ano) e demais anos.

Testes: `python3 -I test_escala.py` (guardas sintéticas, vínculo, caminho literal, catálogo).

## Híbrido v5
`hibrido_lib.py` + `montar_hibrido.py`: aceita só se a linha do modelo (estável nas duas ordens) coincide com o mapeamento determinístico do banco (b) ou do QConcursos (c); (c) nunca sozinha; "fora do programa" só sem linha do modelo E sem (b)/(c). Saídas (0600, em `$MILITAR_SPEC_DIR`): `reclassificacao-proposta.csv` (+ fonte_banco_linha, fonte_qc_linha, concordancia, decisao), `reclassificacao-fila-revisao.csv`, `escala/metricas-hibrido.json`. Testes: `python3 -m unittest test_hibrido test_escala`.
