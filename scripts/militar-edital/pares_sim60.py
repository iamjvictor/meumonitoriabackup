"""Simulação (NÃO aplica nada): limiar 60% (n>=5) vs 80%. Gera escala/pares-sim60-resumo.json, pares-sim60-incremental.csv (pares só do 60%) e
pares-sim60-qa50.csv (amostra cega de ~50 pares, ids_amostra com 2 questões). 0600, sem enunciado."""
import collections, csv, json, os, random
import pares_lib, pares_topico as pt
from escala_lib import hkey

def run(th):
    pares_lib.THRESH = th
    qs, cat = pt.carregar(); g = pt.pares(qs); rows = pt.tabela(g); res, prop = pt.simular(rows, g)
    return g, rows, res, prop

g8, rows8, res8, prop8 = run(0.8); ids8 = {r['par_id'] for r in prop8}
g6, rows6, res6, prop6 = run(0.6)
inc = [r for r in prop6 if r['par_id'] not in ids8]
por = collections.defaultdict(lambda: dict(pares=0, questoes_passam=0))
for r in inc: por[r['escola']]['pares'] += 1; por[r['escola']]['questoes_passam'] += r['_ganho']
resumo = dict(limiar_60=dict(pares_proposta=len(prop6), questoes_passam=sum(r['_ganho'] for r in prop6), por_escola=res6['por_escola']),
              limiar_80=dict(pares_proposta=len(prop8), questoes_passam=sum(r['_ganho'] for r in prop8), por_escola=res8['por_escola']),
              so_no_60=dict(pares=len(inc), questoes_passam=sum(r['_ganho'] for r in inc), por_escola=dict(por)))
def w(name, cols, data):
    p = os.path.join(pt.D, name); fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
        x = csv.DictWriter(f, fieldnames=cols, delimiter=';', extrasaction='ignore'); x.writeheader(); x.writerows(data)
    os.chmod(p, 0o600)
def amostra(r):
    return ' ; '.join(sorted((q['id'] for q in g6[r['_k']] if q['a_key'] == r['_lk']), key=hkey)[:2])
COLS = ['par_id', 'escola', 'familia', 'disciplina', 'topico_banco', 'assunto_qc', 'n_questoes', 'linha_proposta', 'distribuicao_modelo', 'ids_amostra']
data = [dict(r, ids_amostra=amostra(r)) for r in inc]
w('pares-sim60-incremental.csv', COLS, data)
random.Random(60).shuffle(data)  # amostra determinística, sem viés de ordem; no máximo 50, espalhada pelas escolas
by = collections.defaultdict(list)
for r in data: by[r['escola']].append(r)
pick = []
while len(pick) < min(50, len(data)):
    for e in sorted(by):
        if by[e] and len(pick) < 50: pick.append(by[e].pop())
w('pares-sim60-qa50.csv', COLS, pick)
fd = os.open(os.path.join(pt.D, 'pares-sim60-resumo.json'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f: json.dump(resumo, f, ensure_ascii=False, indent=1)
print(json.dumps({k: {x: y for x, y in v.items() if x != 'por_escola'} for k, v in resumo.items()}), '\n', json.dumps(resumo['so_no_60']['por_escola'], ensure_ascii=False), len(pick))
