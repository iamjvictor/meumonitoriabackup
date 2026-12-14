"""Rodada 4 de editais: híbrido contra o programa REAL nos ids que saíram de sem_edital (escala/ids-novo-edital.csv, do Sênior).
Gera escala/atualizacao-editais-r4-por-id.csv (formato da proposta: decisão por id, motivo obrigatório fora de aceito, aceitos pendente_qa),
escala/atualizacao-editais-r4-contagens.csv e qa2/amostra-editais-r4-qa.csv (50 ids estratificados por escola entre os aceitos novos, SEM a resposta).
Uso: atualizacao_r4.py (depois que os lotes novos foram classificados e o montar_hibrido.py rodou)."""
import collections, csv, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC, hkey, load_vinculo, program_for
from montar_hibrido import COLS, write_private

IDS = os.path.join(SPEC, 'escala', 'ids-novo-edital.csv'); PROPOSTA = os.path.join(SPEC, 'reclassificacao-proposta.csv')
OUT = os.path.join(SPEC, 'escala', 'atualizacao-editais-r4-por-id.csv'); CONT = os.path.join(SPEC, 'escala', 'atualizacao-editais-r4-contagens.csv')
AMOSTRA = os.path.join(SPEC, 'qa2', 'amostra-editais-r4-qa.csv'); DEC = {'aceito', 'revisao_humana', 'imagem', 'idioma_misto'}
def rd(p): return list(csv.DictReader(open(p, encoding='utf-8-sig', newline=''), delimiter=';'))

def build():
    ids = [r['id'] for r in rd(IDS)]; prop = {r['id']: r for r in rd(PROPOSTA)}; vinc = load_vinculo(); out, escola = [], {}
    for i in dict.fromkeys(ids):  # ordem do arquivo, sem repetição
        v = vinc.get(i, {}); escola[i] = v.get('escola', '')
        if i in prop: out.append(dict(prop[i]))
        else:
            r = dict.fromkeys(COLS, ''); r.update(id=i, estado='abstencao', decisao='revisao_humana')
            r['motivo'] = 'programa da edição não disponível para o híbrido' if not program_for(v) else 'sem saída do modelo local (reprocessar)'
            out.append(r)
    return ids, out, escola

def amostra(out, escola, n=50):
    por = collections.defaultdict(list)
    for r in out:
        if r['decisao'] == 'aceito': por[escola[r['id']]].append(r)
    for e in por: por[e].sort(key=lambda r: hkey(r['id'] + 'r4'))
    esc, i = [], 0
    while len(esc) < min(n, sum(len(v) for v in por.values())):
        for e in sorted(por):
            if i < len(por[e]) and len(esc) < n: esc.append(por[e][i])
        i += 1
    esc.sort(key=lambda r: hkey(r['id'] + 'r4ordem'))
    os.makedirs(os.path.dirname(AMOSTRA), exist_ok=True)
    write_private(AMOSTRA, [dict(id=r['id'], escola=escola[r['id']]) for r in esc], ['id', 'escola'])
    return esc

def run():
    ids, out, escola = build(); write_private(OUT, out, COLS)
    cont = collections.defaultdict(collections.Counter)
    for r in out: cont[escola[r['id']]][r['decisao']] += 1
    cols = ['escola', 'aceito', 'revisao_humana', 'imagem', 'idioma_misto', 'total']
    write_private(CONT, [dict(escola=e, total=sum(c.values()), **{k: c.get(k, 0) for k in cols[1:-1]}) for e, c in sorted(cont.items())], cols)
    amostra(out, escola); return ids, out, cont

if __name__ == '__main__':
    ids, out, cont = run(); print(len(ids), len(out), {e: dict(c) for e, c in sorted(cont.items())})
