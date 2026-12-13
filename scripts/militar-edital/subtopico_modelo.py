"""E5: voto do modelo local no subtópico (3ª fonte da árvore canônica). prep: gera a entrada local (com enunciado, 0600, nunca sai do Mac) a partir de
arvore/modelo-entrada-<escola>.csv; conv: junta as duas ordens do modelo em arvore/modelo-subtopico-<escola>.csv (id;subtopico;confianca).
Regra: só vale quando as duas ordens escolhem o MESMO candidato (confianca 'alta'); senão subtopico vazio. Uso: subtopico_modelo.py prep|conv <escola>"""
import csv, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import SPEC
ARV = os.path.join(SPEC, 'base-reclassificada-e4', 'arvore')
ESCOLAS = ['escola-naval', 'eear', 'cn', 'esa', 'espcex', 'ciaga', 'eam', 'ita', 'afa', 'cfn', 'epcar', 'ime']

def rd(p): return list(csv.DictReader(open(p, encoding='utf-8-sig', newline=''), delimiter=';'))
def entrada_csv(e): return os.path.join(ARV, f'modelo-entrada-{e}.csv')
def p_in(e): return os.path.join(ARV, f'.subtopico-{e}-entrada.jsonl')
def p_raw(e): return os.path.join(ARV, f'.subtopico-{e}-bruto.jsonl')
def p_out(e): return os.path.join(ARV, f'modelo-subtopico-{e}.csv')
def priv(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f: f.write(text)
def candidatos(txt):
    out = []
    for c in txt.split(' || '):
        chave, _, nome = c.partition(' :: ')
        if chave.strip(): out.append(dict(chave=chave.strip(), nome=(nome or chave).strip()))
    return out

def prep(e):
    itens = {}
    wanted = {r['id'] for r in rd(entrada_csv(e))}
    for l in open(os.path.join(SPEC, 'itens.jsonl')):
        d = json.loads(l)
        if d['id'] in wanted: itens[d['id']] = d
    rows = []
    for r in rd(entrada_csv(e)):
        d = itens[r['id']]
        rows.append(json.dumps(dict(id=r['id'], materia=r['materia'], topico=r['topico'], candidatos=candidatos(r['candidatos']), enunciado=d['statement_text'],
                                    alternativas=[a['text'] for a in d['alternatives']], possui_imagem=d['image_count'] > 0), ensure_ascii=False, sort_keys=True))
    priv(p_in(e), '\n'.join(rows) + '\n'); return len(rows)

def conv(e):
    cand = {r['id']: {c['chave'] for c in candidatos(r['candidatos'])} for r in rd(entrada_csv(e))}
    raws = {}
    for l in open(p_raw(e)):
        d = json.loads(l); raws[d['id']] = d
    out = []
    for i in cand:  # na ordem da entrada; todo id aparece
        d = raws.get(i, {}); a, b = d.get('escolha_ordem1', ''), d.get('escolha_ordem2', '')
        ok = bool(a) and a == b and a in cand[i] and not d.get('erro') and not d.get('motivo_pre')
        out.append(dict(id=i, subtopico=a if ok else '', confianca='alta' if ok else ''))
    path = p_out(e); fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=['id', 'subtopico', 'confianca'], delimiter=';'); w.writeheader(); w.writerows(out)
    return len(out), sum(1 for r in out if r['subtopico'])

def delta(e):
    """A entrada do Sênior é regerada; refaz só o que mudou: ids novos ou cujo conjunto de candidatos mudou desde a última rodada. Junta o bruto novo ao antigo."""
    usados = {}
    for l in open(p_in(e)):
        d = json.loads(l); usados[d['id']] = {c['chave'] for c in d['candidatos']}
    precisa = [r['id'] for r in rd(entrada_csv(e)) if usados.get(r['id']) != {c['chave'] for c in candidatos(r['candidatos'])}]
    if not precisa: return 0
    itens = {}; want = set(precisa)
    for l in open(os.path.join(SPEC, 'itens.jsonl')):
        d = json.loads(l)
        if d['id'] in want: itens[d['id']] = d
    rows = []
    for r in rd(entrada_csv(e)):
        if r['id'] not in want: continue
        d = itens[r['id']]
        rows.append(json.dumps(dict(id=r['id'], materia=r['materia'], topico=r['topico'], candidatos=candidatos(r['candidatos']), enunciado=d['statement_text'],
                                    alternativas=[a['text'] for a in d['alternatives']], possui_imagem=d['image_count'] > 0), ensure_ascii=False, sort_keys=True))
    priv(os.path.join(ARV, f'.subtopico-{e}-delta-entrada.jsonl'), '\n'.join(rows) + '\n'); return len(rows)

def merge(e):
    novo = os.path.join(ARV, f'.subtopico-{e}-delta-bruto.jsonl'); raws = {}
    for pth in (p_raw(e), novo):
        if os.path.exists(pth):
            for l in open(pth): d = json.loads(l); raws[d['id']] = d
    priv(p_raw(e), ''.join(json.dumps(v, ensure_ascii=False, sort_keys=True) + '\n' for v in raws.values()))
    # a entrada usada passa a ser a nova (delta substitui os ids refeitos)
    usados = {}
    for pth in (p_in(e), os.path.join(ARV, f'.subtopico-{e}-delta-entrada.jsonl')):
        if os.path.exists(pth):
            for l in open(pth): d = json.loads(l); usados[d['id']] = l
    priv(p_in(e), ''.join(usados.values())); return len(raws)

if __name__ == '__main__':
    cmd, e = sys.argv[1], sys.argv[2]
    print({'prep': prep, 'conv': conv, 'delta': delta, 'merge': merge}[cmd](e))
