"""Aplica as guardas (escala_lib.decide) à saída bruta do lote e grava a proposta + métricas. Uso: montar_proposta.py N"""
import collections, csv, glob, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import *
COLS = ['id', 'classificacao_atual', 'materia_edital', 'topico_edital', 'subtopico_edital', 'linha_edital', 'confianca', 'estado', 'motivo', 'materia_agrupador_edital', 'disciplina_modelo', 'linha_candidata']

def build(lote, spec=SPEC):
    ent = {}; 
    for l in open(os.path.join(spec, 'escala', f'lote-{lote}-entrada.jsonl')):
        e = json.loads(l); ent[e['id']] = e
    raws = [json.loads(l) for l in open(os.path.join(spec, 'escala', f'lote-{lote}-bruto.jsonl'))]
    catalog = json.load(open(os.path.join(spec, 'escala', 'catalogo-escala.json')))
    csvs = {}; out = []
    for raw in raws:
        e = ent[raw['id']]; key = e['programa']; fname = key.split('|')[0]
        rows = csvs.setdefault(fname, read_csv_at(spec, fname))
        lines = {x['registro']: x['texto'] for disc in catalog[key].values() for x in disc}
        estado, motivo, reg = decide(raw, e, lines)
        row = dict.fromkeys(COLS, ''); row.update(id=e['id'], classificacao_atual=e['classificacao_atual'], estado=estado, motivo=motivo, disciplina_modelo=raw.get('disciplina') or '',
                   linha_candidata=(f"{fname}:{raw['registro']}" if raw.get('registro') else ''))
        if reg:
            r = rows[reg - 2]
            row.update(materia_edital=r['disciplina'], topico_edital=r['topico'], subtopico_edital=r['subtopico'], materia_agrupador_edital=r['materia'],
                       linha_edital=f'{fname}:{reg}', confianca=r['confianca'])
        out.append(row)
    return out, ent

def read_csv_at(spec, name):
    with open(os.path.join(spec, name), encoding='utf-8-sig', newline='') as f: rows = list(csv.DictReader(f, delimiter=';'))
    return rows

def write_private(path, rows):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=COLS, delimiter=';'); w.writeheader(); w.writerows(rows)
    os.chmod(path, 0o600)

def metrics(out, ent):
    n = len(out); an = sum(r['estado'] == 'analisado' for r in out)
    por_escola = collections.defaultdict(lambda: [0, 0])
    for r in out:
        s = ent[r['id']]['escola']; por_escola[s][0] += 1; por_escola[s][1] += r['estado'] == 'analisado'
    return {'total': n, 'analisados': an, 'cobertura': round(an / n, 4) if n else 0,
            'abstencoes_por_motivo': dict(collections.Counter(r['motivo'] for r in out if r['estado'] != 'analisado')),
            'por_escola': {k: {'total': v[0], 'analisados': v[1]} for k, v in por_escola.items()}}

if __name__ == '__main__':
    lote = sys.argv[1]; out, ent = build(lote); d = os.path.join(SPEC, 'escala')
    write_private(os.path.join(d, f'lote-{lote}-proposta.csv'), out)
    m = metrics(out, ent); open(os.path.join(d, f'lote-{lote}-metricas.json'), 'w').write(json.dumps(m, ensure_ascii=False, indent=1))
    allrows = []
    for p in sorted(glob.glob(os.path.join(d, 'lote-*-proposta.csv'))):
        allrows += list(csv.DictReader(open(p, encoding='utf-8-sig', newline=''), delimiter=';'))
    write_private(os.path.join(SPEC, 'reclassificacao-proposta.csv'), allrows)
    print(json.dumps(m, ensure_ascii=False))
