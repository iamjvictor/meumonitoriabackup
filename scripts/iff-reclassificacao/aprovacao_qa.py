"""Gera o plano de 29 questões aprovado em 19/12/2026, preservando a revisão cega."""
import csv
import json
import sys
from collections import Counter
from pathlib import Path

from iff_reclassificacao import application_plan, counts

CONFIRMED = {(2010, 21), (2011, 22), (2013, 27), (2013, 30), (2014, 27),
             (2018, 22), (2023, 22), (2011, 20), (2016, 21), (2020, 21)}

def generate(folder: Path):
    rows = json.loads((folder / 'revisao.json').read_text())
    export = json.loads((folder / 'export-ciencias-naturais-iff.json').read_text())
    assert len(rows) == export['total'] == 126
    assert Counter(row['status'] for row in rows) == {
        'aceita': 19, 'revisão humana': 22, 'fora do escopo (outra disciplina)': 85}
    confirmed = set()
    for row in rows:
        key = row['ano'], row['numero']
        row['origem_aceite'] = 'revisão inicial' if row['status'] == 'aceita' else ''
        if key in CONFIRMED:
            assert key not in confirmed and row['status'] == 'revisão humana'
            assert row['banco_subtopic'] and row['banco_subsubtopic']
            confirmed.add(key)
            row['status'] = row['status_se_programa_aprovado'] = 'aceita'
            row['origem_aceite'] = 'confirmado pelo QA 1'
    assert confirmed == CONFIRMED
    plan = application_plan(rows, export)
    assert len(plan['changes']) == len({change['id'] for change in plan['changes']}) == 29
    origins = {row['id']: row['origem_aceite'] for row in rows}
    for change in plan['changes']:
        change['origin'] = origins[change['id']]
    import hashlib
    payload = json.dumps(plan['changes'], ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    plan['sha256'] = hashlib.sha256(payload.encode()).hexdigest()
    plan['source'] += '; aprovação do usuário após revisão cega do QA 1 em 19/12/2026'
    for name, data in [('plano-aprovado', plan), ('revisao-aprovada', rows),
                       ('contagens-aprovadas', counts(rows, export['total']))]:
        (folder / f'{name}.json').write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    with (folder / 'revisao-aprovada.csv').open('w', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)

if __name__ == '__main__':
    generate(Path(sys.argv[1]))
