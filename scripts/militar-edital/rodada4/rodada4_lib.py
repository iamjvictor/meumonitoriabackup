"""Utilitários da rodada 4 (lacunas de editais): leitura/gravação dos CSVs de programas e validação. Sem rede."""
import csv, os, re
B = os.path.dirname(os.path.abspath(__file__))
HDR = ['grupo','concurso','edicao','especialidade','fase','disciplina','materia','topico','subtopico','url','localizador','confianca','observacao']

def read(csv_name):
    return list(csv.reader(open(os.path.join(B, csv_name), encoding='utf-8'), delimiter=';'))

def append_new(csv_name, new_rows, key_prefix_fn=None):
    """Acrescenta linhas; pula edições já presentes (mesma string de edição). Retorna (n_adicionadas, edicoes_puladas)."""
    p = os.path.join(B, csv_name)
    rows = read(csv_name)
    assert rows[0] == HDR, rows[0]
    ie = HDR.index('edicao')
    have = {r[ie] for r in rows[1:]}
    add = [r for r in new_rows if r[ie] not in have]
    skipped = sorted({r[ie] for r in new_rows if r[ie] in have})
    if add:
        with open(p, 'w', newline='', encoding='utf-8') as f:
            w = csv.writer(f, delimiter=';', quoting=csv.QUOTE_MINIMAL, lineterminator='\r\n'); w.writerows(rows + add)
    return len(add), skipped

def validate(new_rows, expected_disciplines, min_rows, allow_empty=()):
    """Falha se: campo vazio, disciplina esperada ausente, poucas linhas. Valida por edição."""
    from collections import defaultdict
    by = defaultdict(list)
    for r in new_rows:
        assert len(r) == len(HDR), len(r)
        for k, v in zip(HDR, r):
            assert v.strip() or k in allow_empty, (r[HDR.index('edicao')], k)
        by[r[HDR.index('edicao')]].append(r)
    for ed, rs in by.items():
        discs = {r[HDR.index('disciplina')] for r in rs}
        miss = set(expected_disciplines) - discs
        assert not miss, (ed, 'disciplinas ausentes', miss)
        assert len(rs) >= min_rows, (ed, len(rs), min_rows)
    return {ed: len(rs) for ed, rs in by.items()}
