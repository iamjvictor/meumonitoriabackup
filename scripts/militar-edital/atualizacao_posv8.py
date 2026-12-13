"""CSV de atualização por id (pós-v8) para o Sênior consolidar: ids da base que mudam de decisão ou estavam nao_processado + EEAR Inglês refeitos.
Quem não tem programa da edição extraído NÃO é classificado pelo modelo: fica revisao_humana (ou imagem) com motivo legível; nada fica nao_processado.
Tudo 0600, sem enunciado. Uso: atualizacao_posv8.py"""
import collections, csv, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC, load_vinculo, program_for, build_program, read_csv
from montar_hibrido import COLS, write_private

BASE = os.path.join(SPEC, 'base-reclassificada-e4', 'base-reclassificada-proposta.csv')
PROPOSTA = os.path.join(SPEC, 'reclassificacao-proposta.csv')
REFAZER = os.path.join(SPEC, 'escala', 'entrada-pos-v8-eear-ingles.csv')
PRE_REGRA = os.path.join(SPEC, 'escala', 'v8-consolidado-pre-regra.csv')  # proposta consolidada no FIM4, antes dos lotes 34/35 e da regra a+c/QC
OUT = os.path.join(SPEC, 'escala', 'atualizacao-posv8-por-id.csv')
DECISOES = {'aceito', 'revisao_humana', 'imagem', 'idioma_misto', 'fora_do_programa'}

def rd(p): return list(csv.DictReader(open(p, encoding='utf-8-sig', newline=''), delimiter=';'))

def sem_programa_motivo(row, v):
    if not row: return 'questão sem linha no vínculo de edital'
    if row['estado'] != 'vinculado': return f"vínculo de edital {row['estado']}"
    return 'programa da edição não extraído' + (' (edição sem linhas de programa no CSV)' if v else ' (edição sem catálogo)')

def build():
    base = rd(BASE); prop = {r['id']: r for r in rd(PROPOSTA)}
    refeitos = {r['id'] for r in rd(REFAZER)} if os.path.exists(REFAZER) else set()
    antes = {r['id']: r['decisao'] for r in rd(PRE_REGRA)} if os.path.exists(PRE_REGRA) else {}
    mudou = {i for i, p_ in prop.items() if antes.get(i) != p_['decisao']}  # mudou na rodada pós-v8: lotes 34/35 e regra nova (só o que é meu; o resto da base é do Sênior)
    vinc = load_vinculo(); imagens = {}
    for l in open(os.path.join(SPEC, 'itens.jsonl')):
        d = json.loads(l); imagens[d['id']] = d['image_count'] > 0
    out, escola = [], {}
    for b in base:
        i = b['id']; escola[i] = b['escola']; p = prop.get(i)
        if p:
            if b['decisao_topico'] == 'nao_processado' or i in refeitos or i in mudou: out.append(dict(p))
            continue
        if b['decisao_topico'] != 'nao_processado': continue
        row = vinc.get(i); v = program_for(row) if row else None
        r = dict.fromkeys(COLS, ''); r.update(id=i, classificacao_atual=b['materia_atual'] + (' > ' + b['topico_atual'] if b['topico_atual'] else ''), estado='abstencao')
        if imagens.get(i): r.update(decisao='imagem', motivo='questão com imagem')
        else: r.update(decisao='revisao_humana', motivo=sem_programa_motivo(row, v))
        out.append(r)
    return base, out, escola

def run():
    base, out, escola = build()
    write_private(OUT, out, COLS)
    cont = collections.defaultdict(collections.Counter)
    for r in out: cont[escola[r['id']]][r['decisao']] += 1
    cols = ['escola'] + sorted(DECISOES - {'fora_do_programa'}) + ['total']
    path = os.path.join(SPEC, 'escala', 'atualizacao-posv8-contagens.csv')
    rows = [dict(escola=e, total=sum(c.values()), **{d: c.get(d, 0) for d in cols[1:-1]}) for e, c in sorted(cont.items())]
    write_private(path, rows, cols)
    return base, out, cont

if __name__ == '__main__':
    base, out, cont = run()
    nao = sum(1 for r in out if r['decisao'] == 'nao_processado')
    print(len(out), 'linhas; nao_processado restantes no CSV:', nao)
    for e, c in sorted(cont.items()): print(e, dict(c))
