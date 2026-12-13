"""Driver: prepare (monta lotes isolados em Specs/.../proxy/escala) e finalize (decide e gera escala/proxy-sem-edital.csv, resumo e amostra cega do QA 2).
Uso: proxy_sem_edital.py prepare | finalize. Tudo 0600; enunciados só nos lotes locais (proxy/escala/lote-*-entrada.jsonl)."""
import collections, csv, glob, json, os, random, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC, hkey, load_vinculo, program_key, build_program, read_csv
import proxy_lib as pl
from montar_hibrido import build as hibrido_build, load_qc, write_private

PROXY = os.path.join(SPEC, 'proxy'); PESC = os.path.join(PROXY, 'escala')
BASE = os.path.join(SPEC, 'base-reclassificada-e4', 'base-reclassificada-proposta.csv')
OUT = os.path.join(SPEC, 'escala', 'proxy-sem-edital.csv'); RESUMO = os.path.join(SPEC, 'escala', 'proxy-sem-edital-resumo.csv')
AMOSTRA = os.path.join(SPEC, 'qa2', 'amostra-proxy-qa.csv'); MAPA = os.path.join(PROXY, 'mapa.json')
COLS = ['id', 'escola', 'ano', 'edicao_proxy', 'distancia_anos', 'topico', 'subtopico', 'decisao', 'motivo', 'familia', 'fonte', 'confianca', 'linha_edital', 'aviso_distancia']
SEMENTE = 'proxy-v1'

def rd(p): return list(csv.DictReader(open(p, encoding='utf-8-sig', newline=''), delimiter=';'))
def sem_edital(): return [r for r in rd(BASE) if r['decisao_topico'] == 'sem_edital']

def prepare(size=200):
    os.makedirs(PESC, exist_ok=True); os.makedirs(os.path.join(SPEC, 'qa2'), exist_ok=True)
    for c in ('aeronautica.csv', 'exercito.csv', 'ita.csv', 'marinha.csv', 'marinha-exercito.csv'):
        link = os.path.join(PROXY, c)
        if not os.path.lexists(link): os.symlink(os.path.join(SPEC, c), link)
    vinc = load_vinculo(); itens = {}
    for l in open(os.path.join(SPEC, 'itens.jsonl')):
        d = json.loads(l); itens[d['id']] = d
    import ast  # questões novas da extração (staging E4): mesmo formato de item; só entram as sem_edital
    for l in open(os.path.join(SPEC, 'provas-antigas', 'extraidas', 'questoes-staging.jsonl')):
        d = json.loads(l)
        if d['id_staging'] in itens: continue
        alts = ast.literal_eval(d['alternativas']) if isinstance(d['alternativas'], str) else d['alternativas']
        imgs = ast.literal_eval(d['imagens']) if isinstance(d['imagens'], str) else d['imagens']
        texto = ((d.get('texto_base') or '').strip() + '\n' + (d['enunciado'] or '')).strip()
        itens[d['id_staging']] = dict(id=d['id_staging'], statement_text=texto, alternatives=[{'text': str(v)} for v in (alts.values() if isinstance(alts, dict) else alts)],
                                      image_count=len(imgs or []), exam_year=d['ano_aplicacao'], subject=d.get('materia'), topic=None, subtopic=None)
    mapa, catalog, sel, sem, real = {}, {}, [], {}, {}
    for r in sem_edital():
        row = vinc.get(r['id'], {})
        esc, why = pl.escolher(r['escola'], r['ano'], r['prova'], row.get('especialidade', ''), row.get('familia', ''))
        if not esc: sem[r['id']] = why; continue
        if esc['distancia'] == 0: real[r['id']] = dict(familia=esc['familia'], edicao_real=esc['v']['edicao'].strip()); continue  # já tem edital real (rodada 4): o híbrido roda contra o programa real, não contra proxy
        key = program_key(esc['v'])
        if key not in catalog: catalog[key] = build_program(read_csv(esc['v']['csv']), esc['v'])
        mapa[r['id']] = dict(familia=esc['familia'], edicao_proxy=esc['v']['edicao'].strip(), edicao_ano=esc['edicao_ano'], distancia=esc['distancia'], programa=key)
        sel.append((key, esc, itens[r['id']], r['escola']))
    sel.sort(key=lambda t: (t[3], hkey(t[2]['id'] + SEMENTE)))
    for f in glob.glob(os.path.join(PESC, 'lote-*')): os.remove(f)
    n_lotes = 0
    for i in range(0, len(sel), size):
        n_lotes += 1; lote = sel[i:i + size]
        fd = os.open(os.path.join(PESC, f'lote-{n_lotes}-entrada.jsonl'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            for key, esc, d, escola in lote:
                f.write(json.dumps({'id': d['id'], 'programa': key, 'escola': escola, 'ano': int(d['exam_year']),
                    'classificacao_atual': ' > '.join(p for p in (d.get('subject'), d.get('topic'), d.get('subtopic')) if p and p != 'None'),
                    'enunciado': d['statement_text'], 'alternativas': [a['text'] for a in d['alternatives']], 'possui_imagem': d['image_count'] > 0}, ensure_ascii=False, sort_keys=True) + '\n')
    for name, obj in (('catalogo-escala.json', catalog), ('../mapa.json', dict(mapa=mapa, sem_proxy=sem, edital_real=real))):
        fd = os.open(os.path.join(PESC, name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f: json.dump(obj, f, ensure_ascii=False, indent=1, sort_keys=True)
    return len(sel), n_lotes, len(sem)

def finalize():
    base = {r['id']: r for r in sem_edital()}; M = json.load(open(MAPA)); mapa, sem, real = M['mapa'], M['sem_proxy'], M.get('edital_real', {})
    qc = load_qc(); decididos = {}
    for p in sorted(glob.glob(os.path.join(PESC, 'lote-*-bruto.jsonl')), key=lambda x: int(re.search(r'lote-(\d+)-', x).group(1))):
        n = re.search(r'lote-(\d+)-', p).group(1)
        out, _, _ = hibrido_build(n, spec=PROXY, qc=qc)
        for r in out: decididos[r['id']] = r
    estab = {f: pl.estabilidade(f) for f in pl.FAMILIAS}
    rows = []
    for i, b in base.items():
        base_row = dict.fromkeys(COLS, ''); base_row.update(id=i, escola=b['escola'], ano=b['ano'], fonte='edital_proxy')
        if i in sem: rows.append(dict(base_row, decisao='revisao_humana', motivo=sem[i])); continue
        if i in real: rows.append(dict(base_row, edicao_proxy=real[i]['edicao_real'], distancia_anos=0, familia=real[i]['familia'], decisao='revisao_humana', motivo='edital real do ano disponível (rodada 4): classificar pelo vínculo real, não por proxy', fonte='edital_real_pendente')); continue
        m = mapa[i]; base_row.update(edicao_proxy=m['edicao_proxy'], distancia_anos=m['distancia'], familia=m['familia'], aviso_distancia='sim' if m['distancia'] > pl.LONGE else '')
        d = decididos.get(i)
        if d is None: rows.append(dict(base_row, decisao='revisao_humana', motivo='aguardando classificação do modelo local')); continue
        base_row.update(topico=d['topico_edital'], subtopico=d['subtopico_edital'], linha_edital=d['linha_edital'])
        if d['decisao'] == 'aceito':
            texto = ' | '.join(x for x in (d['materia_edital'], d['materia_agrupador_edital'], d['topico_edital'], d['subtopico_edital']) if x and x.strip())
            if pl.estavel(m['familia'], texto, estab[m['familia']]):
                rows.append(dict(base_row, decisao='aceito_proxy', motivo='modelo estável coincide com banco/QC; linha presente em ≥2 edições da família' if len(pl.edicoes(m['familia'])) > 1 else 'modelo estável coincide com banco/QC; edição proxy única', confianca='média'))
            else:
                rows.append(dict(base_row, topico='', subtopico='', decisao='revisao_humana', motivo='tópico só em uma edição disponível (instável): pode não ter sido cobrado na época', linha_edital=''))
        else:
            rows.append(dict(base_row, topico='', subtopico='', linha_edital='', decisao='revisao_humana', motivo=d['motivo'] or d['decisao']))
    rows.sort(key=lambda r: (r['escola'], r['ano'], r['id']))
    write_private(OUT, rows, COLS)
    cont = collections.defaultdict(collections.Counter)
    for r in rows: cont[r['escola']][r['decisao']] += 1
    longe = collections.Counter(r['escola'] for r in rows if r['aviso_distancia'])
    write_private(RESUMO, [dict(escola=e, aceito_proxy=c['aceito_proxy'], revisao_humana=c['revisao_humana'], total=sum(c.values()), distancia_maior_que_8_anos=longe.get(e, 0)) for e, c in sorted(cont.items())],
                  ['escola', 'aceito_proxy', 'revisao_humana', 'total', 'distancia_maior_que_8_anos'])
    amostra(rows); return rows

def amostra(rows, n=60):
    """60 ids estratificados por escola entre os aceito_proxy; sem a resposta (nada de tópico/linha); ordem embaralhada de forma determinística."""
    por = collections.defaultdict(list)
    for r in rows:
        if r['decisao'] == 'aceito_proxy': por[r['escola']].append(r)
    for e in por: por[e].sort(key=lambda r: hkey(r['id'] + SEMENTE))
    escolhidos, i = [], 0
    while len(escolhidos) < min(n, sum(len(v) for v in por.values())):  # round-robin: cobre todas as escolas antes de repetir
        for e in sorted(por):
            if i < len(por[e]) and len(escolhidos) < n: escolhidos.append(por[e][i])
        i += 1
    escolhidos.sort(key=lambda r: hkey(r['id'] + SEMENTE + 'ordem'))
    write_private(AMOSTRA, [dict(id=r['id'], escola=r['escola'], ano=r['ano'], familia=r['familia']) for r in escolhidos], ['id', 'escola', 'ano', 'familia'])
    return escolhidos

if __name__ == '__main__':
    if sys.argv[1] == 'prepare': print(prepare())
    elif sys.argv[1] == 'finalize':
        rows = finalize(); print(len(rows), collections.Counter(r['decisao'] for r in rows))
