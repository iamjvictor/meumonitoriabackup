"""Gera escala/pares-topico.csv, pares-resumo.json (simulação) e pares-qa-top100.csv (sem enunciado, 0600). Uso: pares_topico.py"""
import collections, csv, glob, json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC, load_vinculo, hkey
from montar_hibrido import load_qc, write_private
from pares_lib import *
D = os.path.join(SPEC, 'escala')

def carregar():
    vinc = load_vinculo(); qc = load_qc(); cat = json.load(open(os.path.join(D, 'catalogo-escala.json')))
    qs = []
    for p in sorted(glob.glob(os.path.join(D, 'lote-*-bruto.jsonl'))):
        n = int(re.search(r'lote-(\d+)-', p).group(1))
        ent = {json.loads(l)['id']: json.loads(l) for l in open(os.path.join(D, f'lote-{n}-entrada.jsonl'))}
        for l in open(p):
            raw = json.loads(l); e = ent[raw['id']]; v = vinc[raw['id']]; key = e['programa']
            lines = {x['registro']: x['texto'] for xs in cat[key].values() for x in xs}
            reg, regb = int(raw.get('registro') or 0), int(raw.get('registro_b') or 0)
            a = reg if reg and reg == regb and reg in lines else 0
            q = qc.get(raw['id'])
            qs.append(dict(id=raw['id'], lote=n, escola=e['escola'], fam=familia(v['edicao_edital']), edicao=v['edicao_edital'], programa=key, disc=raw.get('disciplina') or '',
                           label=e['classificacao_atual'], qc=(q or {}).get('assuntos_qc', ''), a=a, a_key=line_key(lines[a]) if a else '', a_txt=lines.get(a, ''),
                           motivo_pre=raw.get('motivo_pre') or '', erro=raw.get('erro') or ''))
    return qs, cat

def pares(qs):
    """Só questões com disciplina decidida pelo modelo e sem imagem/idioma misto/erro entram nos pares."""
    g = collections.defaultdict(list)
    for q in qs:
        if q['motivo_pre'] or q['erro'] or q['disc'] in ('', 'ABSTER'): continue
        g[par_key(q['escola'], q['fam'], q['disc'], q['label'], q['qc'])].append(q)
    return g

def tabela(g):
    rows = []
    for k, items in g.items():
        cnt = collections.Counter(q['a_key'] for q in items if q['a_key']); n = len(items)
        estado, lk = proposta(cnt, n)
        txt = {q['a_key']: q['a_txt'] for q in items if q['a_key']}; ex = {}
        for q in items:
            if q['a_key'] and q['a_key'] not in ex: ex[q['a_key']] = f"{q['programa'].split('|')[0]}:{q['a']}"
        esc, fam, disc, top, qc = k.split('\x1f')
        rows.append(dict(par_id=hkey(k)[:10], escola=esc, familia=fam, disciplina=items[0]['disc'], topico_banco=top, assunto_qc=qc, n_questoes=n,
                         edicoes=' ; '.join(sorted({q['edicao'] for q in items})), estado_par=estado,
                         linhas_candidatas=' || '.join(f'{ex[x]} [{c}/{n}] {txt[x][:140]}' for x, c in cnt.most_common(3)),
                         distribuicao_modelo=' ; '.join(f'{ex[x]}: {c}/{n}' for x, c in cnt.most_common(3)) or 'sem linha estável',
                         linha_proposta=txt.get(lk, '')[:300] if lk else '', _lk=lk or '', _k=k))
    rows.sort(key=lambda r: (-r['n_questoes'], r['par_id']))
    return rows

def simular(rows, g):
    """Quantas questões que NÃO são aceitas hoje passariam a a+b' se os pares propostos fossem aprovados (b' = linha do par)."""
    prop = [r for r in rows if r['estado_par'] == 'proposta_par']
    def ganho(r): return sum(1 for q in g[r['_k']] if q['a_key'] == r['_lk'])
    out = {'pares_totais': len(rows), 'pares_proposta': len(prop), 'pares_revisar': len(rows) - len(prop), 'questoes_em_pares': sum(r['n_questoes'] for r in rows)}
    for r in prop: r['_ganho'] = ganho(r)
    out['por_escola'] = {}
    for esc in sorted({r['escola'] for r in rows}):
        pe = [r for r in prop if r['escola'] == esc]
        out['por_escola'][esc] = dict(pares=sum(r['escola'] == esc for r in rows), propostos=len(pe), questoes_passam=sum(r['_ganho'] for r in pe))
    out['cumulativo_top'] = {str(t): dict(pares=len(prop[:t]), questoes_passam=sum(r['_ganho'] for r in prop[:t]),
                                         por_escola={e: sum(r['_ganho'] for r in prop[:t] if r['escola'] == e) for e in out['por_escola']}) for t in (50, 100, 200)}
    return out, prop

def mapa_aprovado(rows, g, cat, aprovados):
    """{id_questao: (par_id, registro)}: para cada par APROVADO pelo QA, resolve a linha do par (por texto) no programa da própria edição de cada questão."""
    out = {}
    for r in rows:
        if r['par_id'] not in aprovados or r['estado_par'] != 'proposta_par': continue
        for q in g[r['_k']]:
            for xs in cat[q['programa']].values():
                for x in xs:
                    if line_key(x['texto']) == r['_lk']: out[q['id']] = (r['par_id'], x['registro'])
    return out

if __name__ == '__main__':
    qs, cat = carregar(); g = pares(qs); rows = tabela(g); res, prop = simular(rows, g)
    COLS = ['par_id', 'escola', 'familia', 'disciplina', 'topico_banco', 'assunto_qc', 'n_questoes', 'edicoes', 'estado_par', 'linhas_candidatas', 'distribuicao_modelo', 'linha_proposta']
    for path, cols, data in [(os.path.join(D, 'pares-topico.csv'), COLS, rows)]:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
            w = csv.DictWriter(f, fieldnames=cols, delimiter=';', extrasaction='ignore'); w.writeheader(); w.writerows(data)
        os.chmod(path, 0o600)
    top = prop[:100]; qa = []
    for r in top:
        ids = sorted((q['id'] for q in g[r['_k']] if q['a_key'] == r['_lk']), key=hkey)[:2]
        qa.append(dict(r, ids_amostra=' ; '.join(ids)))
    fd = os.open(os.path.join(D, 'pares-qa-top100.csv'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    cols = ['par_id', 'escola', 'familia', 'disciplina', 'topico_banco', 'assunto_qc', 'n_questoes', 'linha_proposta', 'distribuicao_modelo', 'ids_amostra']
    with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=cols, delimiter=';', extrasaction='ignore'); w.writeheader(); w.writerows(qa)
    fd = os.open(os.path.join(D, 'pares-resumo.json'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f: json.dump(res, f, ensure_ascii=False, indent=1)
    print(json.dumps(res, ensure_ascii=False, indent=1))
