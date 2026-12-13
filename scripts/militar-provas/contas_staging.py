"""E4 passo 5: contas por prova das questões extraídas (staging) × estrutura do edital. Sem enunciado na saída.

Previsto = n_objetivas da estrutura do edital da edição vinculada (estrutura-provas-edital.csv, via estrutura_escola/
estrutura_edicao do catálogo v8); sem estrutura, fica vazio e a linha diz por quê. Contagem só da versão canônica do caderno.

  python -I contas_staging.py --staging questoes-staging.jsonl --base base-reclassificada-proposta.csv \
      --edicoes edicoes-edital-v8.csv --estrutura estrutura-provas-edital.csv --saida <pasta>
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import unicodedata
from collections import defaultdict

SUBJECT_KEY = {'lingua portuguesa': 'portugues', 'lingua inglesa': 'ingles', 'portugues': 'portugues', 'ingles': 'ingles'}


def fold(text: str) -> str:
    return ''.join(c for c in unicodedata.normalize('NFKD', text or '') if not unicodedata.combining(c)).lower().strip()


def subject_key(materia: str) -> str:
    key = fold(materia).replace('especifica: ', '')
    return SUBJECT_KEY.get(key, key)


def day_key(dia: str) -> str:
    """'1º dia – amarela' → '1º dia'; demais (cadernos sem dia) → ''."""
    head = fold(dia).split(' – ')[0]
    return head.replace('º', 'º') if 'dia' in head and head[:1].isdigit() else ''


def conta(records: list[dict], base: dict[str, dict], editions: dict[str, dict], structure: list[dict]) -> list[dict]:
    canon = [r for r in records if r.get('versao_caderno') != 'outro_codigo']
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for r in canon:
        groups[(r['escola'], r['concurso_edicao'], r['ano_aplicacao'], day_key(r['dia_codigo']), subject_key(r['materia']))].append(r)
    # edição vinculada é da prova (caderno), não da questão: vale para as que já estão no banco também
    exam_edition: dict[tuple, str] = {}
    for r in canon:
        row = base.get(r['id_staging'])
        if row and row['edicao_edital']:
            exam_edition.setdefault((r['escola'], r['concurso_edicao']), row['edicao_edital'])
    rows = []
    for (escola, edicao, ano, dia, materia), recs in sorted(groups.items(), key=lambda kv: tuple(str(k) for k in kv[0])):
        linked = exam_edition.get((escola, edicao), '')
        ed = editions.get(linked)
        previsto, fonte = None, ''
        if not linked:
            fonte = 'sem edital do ano no catálogo'
        elif ed and ed['familia'] in ('CFS', 'EAGS'):
            fonte = 'edital não define quantidade por matéria (CFS/EAGS)'
        elif not ed or not ed.get('estrutura_edicao'):
            fonte = f'edição {linked} sem estrutura no catálogo'
        else:
            match = [s for s in structure if s['escola'] == ed['estrutura_escola'] and s['edicao'] == ed['estrutura_edicao']
                     and subject_key(s['materia']) == materia and (not dia or fold(s['dia_fase']).startswith(dia))]
            if match:
                previsto = sum(int(s['n_objetivas'] or 0) for s in match)
                fonte = f"estrutura {ed['estrutura_edicao']} ({match[0]['localizador']})"
            elif ed['familia'] in ('CFS', 'EAGS'):
                fonte = 'edital não define quantidade por matéria (CFS/EAGS)'
            else:
                fonte = f"matéria sem linha na estrutura de {ed['estrutura_edicao']}"
        status = defaultdict(int)
        for r in recs:
            status[r.get('status_dedup', '')] += 1
        extraidas = len(recs)
        rows.append({
            'escola': escola, 'concurso_edicao': edicao, 'ano_aplicacao': ano, 'dia': dia, 'materia': recs[0]['materia'] or '(sem matéria)',
            'edicao_edital': linked, 'previsto': '' if previsto is None else previsto, 'extraidas': extraidas,
            'diferenca': '' if previsto is None else extraidas - previsto,
            'novas': status['nova'] + status['nova_com_qc'], 'no_banco': status['existe_banco'], 'repetidas_staging': status['repetida_no_staging'],
            'curtas': status['curta_sem_dedup'], 'fonte_previsto': fonte,
        })
    return rows


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    for name in ('staging', 'base', 'edicoes', 'estrutura', 'saida'):
        parser.add_argument(f'--{name}', required=True)
    args = parser.parse_args(argv)
    records = [json.loads(line) for line in open(args.staging, encoding='utf-8') if line.strip()]
    with open(args.base, encoding='utf-8-sig') as handle:
        base = {r['id']: r for r in csv.DictReader(handle, delimiter=';') if r.get('origem') == 'staging_e4'}
    with open(args.edicoes, encoding='utf-8-sig') as handle:
        editions = {r['edicao']: r for r in csv.DictReader(handle, delimiter=';')}
    with open(args.estrutura, encoding='utf-8-sig') as handle:
        structure = list(csv.DictReader(handle, delimiter=';'))
    rows = conta(records, base, editions, structure)
    # assert: soma das linhas = questões canônicas extraídas
    if sum(r['extraidas'] for r in rows) != sum(1 for r in records if r.get('versao_caderno') != 'outro_codigo'):
        raise SystemExit('contas não reconciliam com o staging')
    os.makedirs(args.saida, exist_ok=True)
    cols = list(rows[0].keys())
    path = os.path.join(args.saida, 'contas-staging.csv')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=cols, delimiter=';')
        writer.writeheader()
        writer.writerows(rows)
    quant = [r for r in rows if r['previsto'] != '']
    md = ['# Contas por prova das provas antigas (E4) × estrutura do edital', '',
          f"Questões canônicas extraídas: {sum(r['extraidas'] for r in rows)}; novas: {sum(r['novas'] for r in rows)}; já no banco: {sum(r['no_banco'] for r in rows)}.",
          f"Com previsto no edital: {len(quant)} linhas; batem {sum(1 for r in quant if r['diferenca'] == 0)}; "
          f"faltam {sum(-r['diferenca'] for r in quant if r['diferenca'] < 0)}; sobram {sum(r['diferenca'] for r in quant if r['diferenca'] > 0)}.", '',
          '| Escola | Caderno | Ano aplic. | Dia | Matéria | Edição (edital) | Previsto | Extraídas | Dif. | Novas | No banco | Fonte do previsto |',
          '|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---|']
    for r in rows:
        md.append(f"| {r['escola']} | {r['concurso_edicao']} | {r['ano_aplicacao']} | {r['dia']} | {r['materia']} | {r['edicao_edital'] or '—'} | "
                  f"{r['previsto'] if r['previsto'] != '' else '—'} | {r['extraidas']} | {r['diferenca'] if r['diferenca'] != '' else '—'} | {r['novas']} | {r['no_banco']} | {r['fonte_previsto']} |")
    path_md = os.path.join(args.saida, 'contas-staging.md')
    fd = os.open(path_md, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write('\n'.join(md) + '\n')
    print(json.dumps({'linhas': len(rows), 'com_previsto': len(quant), 'batem': sum(1 for r in quant if r['diferenca'] == 0)}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
