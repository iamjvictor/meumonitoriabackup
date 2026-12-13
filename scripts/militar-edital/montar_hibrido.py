"""Híbrido v5: aplica hibrido_lib sobre as saídas brutas dos lotes. Gera lote-N-hibrido.csv, reclassificacao-proposta.csv (consolidado),
reclassificacao-fila-revisao.csv e metricas-hibrido.json. Tudo 0600, nada de enunciado. Uso: montar_hibrido.py"""
import collections, csv, glob, json, os, re, shutil, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC, verificar_catalogo, linha_chave, read_csv
from hibrido_lib import map_banco, map_qc, concordancia, decidir
from montar_proposta import read_csv_at, COLS as COLS_V4
COLS = COLS_V4 + ['fonte_banco_linha', 'fonte_qc_linha', 'concordancia', 'decisao', 'status_qa', 'linha_chave', 'via_par']
FILA = ['id', 'lote', 'escola', 'classificacao_atual', 'decisao', 'motivo', 'candidatas_ordenadas', 'fontes_que_concordam', 'assuntos_qc']
QC_CSV = os.path.join(SPEC, 'qconcursos', 'qc_evidencia_todas.csv')

def write_private(path, rows, cols):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=cols, delimiter=';'); w.writeheader(); w.writerows(rows)
    os.chmod(path, 0o600)

def ref(fname, regs): return ' ; '.join(f'{fname}:{r}' for r in regs)

def build(lote, spec=SPEC, qc=None, par_map=None):
    d = os.path.join(spec, 'escala')
    ent = {json.loads(l)['id']: json.loads(l) for l in open(os.path.join(d, f'lote-{lote}-entrada.jsonl'))}
    raws = [json.loads(l) for l in open(os.path.join(d, f'lote-{lote}-bruto.jsonl'))]
    catalog = json.load(open(os.path.join(d, 'catalogo-escala.json')))
    csvs, out, fila = {}, [], []
    for raw in raws:
        e = ent[raw['id']]; key = e['programa']; fname = key.split('|')[0]
        rows = csvs.setdefault(fname, read_csv_at(spec, fname))
        plines = [dict(registro=x['registro'], texto=x['texto'], disciplina=disc) for disc, xs in catalog[key].items() for x in xs]
        valid = {l['registro'] for l in plines}
        reg, regb = int(raw.get('registro') or 0), int(raw.get('registro_b') or 0)
        a = reg if reg and reg == regb and reg in valid else 0
        b_set = map_banco(e['classificacao_atual'], plines)
        q = (qc or {}).get(raw['id'])
        if par_map and raw['id'] in par_map and par_map[raw['id']][1] in valid: b_set = sorted(set(b_set) | {par_map[raw['id']][1]})  # b' = linha do par aprovado
        c_set = map_qc(q['materia_qc'], q['assuntos_qc'], plines) if q else []
        decisao, motivo = decidir(raw, a, b_set, c_set, rows[a - 2]['confianca'] if a else '')
        conc = concordancia(a, b_set, c_set)
        row = dict.fromkeys(COLS, ''); row.update(id=e['id'], classificacao_atual=e['classificacao_atual'], disciplina_modelo=raw.get('disciplina') or '',
              linha_candidata=(f'{fname}:{reg}' if reg else ''), estado='analisado' if decisao == 'aceito' else 'abstencao', motivo=motivo,
              fonte_banco_linha=ref(fname, b_set), fonte_qc_linha=ref(fname, c_set), concordancia=conc, decisao=decisao,
              via_par=(par_map or {}).get(raw['id'], ('',))[0], status_qa=('' if decisao != 'aceito' else 'medido_qa2_v5' if int(lote) <= 4 else 'pendente_qa'))
        if decisao == 'aceito':
            r = rows[a - 2]
            row.update(materia_edital=r['disciplina'], topico_edital=r['topico'], subtopico_edital=r['subtopico'], materia_agrupador_edital=r['materia'],
                       linha_edital=f'{fname}:{a}', confianca=r['confianca'], linha_chave=linha_chave(r))
        out.append(row)
        if decisao == 'revisao_humana':
            cands, why = [], collections.defaultdict(list)
            for r_, src in [(reg, 'modelo_ordem1'), (regb, 'modelo_ordem2')] + [(x, 'banco') for x in b_set] + [(x, 'qc') for x in c_set]:
                if r_ and r_ in valid:
                    if r_ not in cands: cands.append(r_)
                    if src not in why[r_]: why[r_].append(src)
            fila.append(dict(id=e['id'], lote=lote, escola=e['escola'], classificacao_atual=e['classificacao_atual'], decisao=decisao, motivo=motivo,
                             candidatas_ordenadas=' ; '.join(f'{fname}:{x}' for x in cands),
                             fontes_que_concordam=' ; '.join(f'{fname}:{x}=' + '+'.join(why[x]) for x in cands), assuntos_qc=(q or {}).get('assuntos_qc', '')))
    return out, fila, ent

def load_qc(path=QC_CSV):
    if not os.path.exists(path): return {}
    with open(path, encoding='utf-8-sig', newline='') as f: return {r['id']: r for r in csv.DictReader(f, delimiter=';')}

def metrics(out, ent):
    m = {'total': len(out)}
    cont = collections.Counter(r['decisao'] for r in out); m['por_decisao'] = dict(cont)
    m['cobertura_aceita'] = round(cont['aceito'] / len(out), 4) if out else 0
    m['concordancia_aceitos'] = dict(collections.Counter(r['concordancia'] for r in out if r['decisao'] == 'aceito'))
    esc = collections.defaultdict(collections.Counter)
    for r in out: esc[ent[r['id']]['escola']][r['decisao']] += 1
    m['por_escola'] = {k: dict(v, total=sum(v.values())) for k, v in esc.items()}
    m['fp'] = 'a medir pelo QA 2 (referência cega congelada), só sobre os aceitos'
    return m

if __name__ == '__main__':
    d = os.path.join(SPEC, 'escala'); qc = load_qc()
    cons = os.path.join(SPEC, 'reclassificacao-proposta.csv')
    v4 = os.path.join(d, 'v4-consolidado.csv')
    if os.path.exists(cons) and not os.path.exists(v4): shutil.copy2(cons, v4); os.chmod(v4, 0o600)
    catalog = json.load(open(os.path.join(d, 'catalogo-escala.json')))
    bad = verificar_catalogo(catalog, {f: read_csv(f) for f in {k.split('|')[0] for k in catalog}})
    if bad: sys.exit(f'ABORTA: catálogo defasado em relação aos CSVs do edital ({len(bad)} linhas, ex. {bad[:2]}); rode preparar_lote.py e reclassifique')
    par_map = None; pa = os.path.join(d, 'pares-aprovados.csv')
    if os.path.exists(pa):  # pares aprovados pelo QA 2 (coluna par_id): b' entra como fonte (b); aceitos seguem pendente_qa
        from pares_topico import carregar, pares, tabela, mapa_aprovado
        aprov = {r['par_id'] for r in csv.DictReader(open(pa, encoding='utf-8-sig'), delimiter=';')}
        qs_, cat_ = carregar(); g_ = pares(qs_); par_map = mapa_aprovado(tabela(g_), g_, cat_, aprov)
    allrows, allfila, res = [], [], {}
    for p in sorted(glob.glob(os.path.join(d, 'lote-*-bruto.jsonl')), key=lambda x: int(re.search(r'lote-(\d+)-', x).group(1))):
        n = re.search(r'lote-(\d+)-', p).group(1)
        out, fila, ent = build(n, qc=qc, par_map=par_map); write_private(os.path.join(d, f'lote-{n}-hibrido.csv'), out, COLS)
        res[f'lote-{n}'] = metrics(out, ent); allrows += out; allfila += fila
    allrows = list({r['id']: r for r in allrows}.values()); allfila = list({r['id']: r for r in allfila}.values())  # id repetido (reprocessado): o lote mais novo vence
    write_private(cons, allrows, COLS); write_private(os.path.join(SPEC, 'reclassificacao-fila-revisao.csv'), allfila, FILA)
    ent_all = {}
    for p in glob.glob(os.path.join(d, 'lote-*-entrada.jsonl')):
        for l in open(p): e = json.loads(l); ent_all[e['id']] = e
    res['total'] = metrics(allrows, ent_all); res['fila_revisao'] = len(allfila)
    fd = os.open(os.path.join(d, 'metricas-hibrido.json'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f: json.dump(res, f, ensure_ascii=False, indent=1)
    print(json.dumps(res['total'], ensure_ascii=False)); print('fila', len(allfila))
