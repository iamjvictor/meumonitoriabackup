"""Seleciona questões com vínculo exato escola+ano e monta os lotes (<=200) + catálogo restrito ao edital. Uso: preparar_lote.py [tamanho]"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import *
args = [a for a in sys.argv[1:] if not a.startswith('--')]
SIZE = int(args[0]) if args else 200
REFAZER = set()  # --refazer=<csv com coluna id>: reprocessa ids que já estão em lotes (ex.: Inglês CFS que ficou sem linha); o lote mais novo vence na consolidação
for a in sys.argv[1:]:
    if a.startswith('--refazer='):
        import csv as _csv
        REFAZER |= {r['id'] for r in _csv.DictReader(open(a.split('=', 1)[1], encoding='utf-8-sig'), delimiter=';')}
assert SIZE <= 200
OUT = os.path.join(SPEC, 'escala'); os.makedirs(OUT, exist_ok=True)
def w(name, text):
    p = os.path.join(OUT, name); tmp = p + '.tmp'; fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)  # atômico: um lote em andamento nunca lê arquivo pela metade
    with os.fdopen(fd, 'w') as f: f.write(text)
    os.replace(tmp, p)
import glob, re
ORDEM = ['EEAR', 'CN', 'Escola Naval', 'ITA', 'EPCAR', 'EsPCEx', 'ESA', 'EAM']
CAT_PATH = os.path.join(OUT, 'catalogo-escala.json')
catalog = dict(json.load(open(CAT_PATH))) if os.path.exists(CAT_PATH) else {}  # mantém programas de lotes anteriores (CSVs conferidos); aeronautica sempre reconstruída dos CSVs ATUAIS (o aeronautica.csv foi alterado por outro agente depois do 1º catálogo; verificar_catalogo confere os demais)
feitos = {json.loads(l)['id'] for f in glob.glob(os.path.join(OUT, 'lote-*-entrada.jsonl')) for l in open(f)} - REFAZER
inicio = max([int(re.search(r'lote-(\d+)-', f).group(1)) for f in glob.glob(os.path.join(OUT, 'lote-*-entrada.jsonl'))] or [0]) + 1
rebuilt = set(); csvs = {}; sel = []; vinc = load_vinculo()
for l in open(os.path.join(SPEC, 'itens.jsonl')):
    d = json.loads(l); row = vinc.get(d['id'])
    v = program_for(row) if row and d['id'] not in feitos else None
    if not v: continue
    csvs.setdefault(v['csv'], read_csv(v['csv']))
    key = program_key(v)
    if key not in rebuilt:
        catalog[key] = build_program(csvs[v['csv']], v); rebuilt.add(key)  # reconstrói do CSV atual as chaves usadas agora; as demais ficam (verificar_catalogo confere)
    if not catalog[key]: continue  # edição sem linhas no CSV do edital -> sem vínculo
    sel.append((key, v, d))
sel.sort(key=lambda t: (ORDEM.index(t[1]['escola']) if t[1]['escola'] in ORDEM else 99, hkey(t[2]['id'])))
assert len({d['id'] for _, _, d in sel}) == len(sel)
lotes = [sel[i:i + SIZE] for i in range(0, len(sel), SIZE)]
for n, lote in enumerate(lotes, inicio):
    w(f'lote-{n}-entrada.jsonl', ''.join(json.dumps({
        'id': d['id'], 'programa': key, 'escola': v['escola'], 'ano': int(d['exam_year']), 'classificacao_atual': ' > '.join(p for p in (d.get('subject'), d.get('topic'), d.get('subtopic')) if p and p != 'None'),
        'enunciado': d['statement_text'], 'alternativas': [a['text'] for a in d['alternatives']], 'possui_imagem': d['image_count'] > 0},
        ensure_ascii=False, sort_keys=True) + '\n' for key, v, d in lote))
for key in list(catalog):  # chaves não usadas agora: refaz do CSV atual quando derivável (o catálogo nunca fica defasado; verificar_catalogo segue como guarda)
    if key in rebuilt: continue
    parts = key.split('|'); v = dict(csv=parts[0], edicao=parts[1], especialidade=parts[2])
    if len(parts) > 3: v['ingles_nivel' if parts[3] == 'ingles-bct' else 'esp_prova'] = 'bct' if parts[3] == 'ingles-bct' else parts[3]
    if v['csv'] == 'aeronautica.csv' and v['especialidade'].startswith('Sargento (CFS): comum') and 'ingles_nivel' not in v: v['ingles_nivel'] = 'basico'
    csvs.setdefault(v['csv'], read_csv(v['csv'])); nb = build_program(csvs[v['csv']], v)
    if nb: catalog[key] = nb
w('catalogo-escala.json', json.dumps(catalog, ensure_ascii=False, sort_keys=True, indent=1))
print('vinculo:', VINCULO_CSV.split('/')[-2], '| lotes a partir de', inicio, '|', len(sel), 'questões;', len(lotes), 'lotes;', {k: sum(len(x) for x in c.values()) for k, c in catalog.items()})
