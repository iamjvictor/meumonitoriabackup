"""Fase 2: monta o plano das 17 questões de revisão humana e, à parte, o plano do CO₂ da iff-2015-27.

Somente leitura: usa a exportação read-only da produção (exportar-producao-readonly.cjs) e as sugestões aprovadas.
Gera planos no mesmo formato de plano.json, aplicáveis por backend/src/scripts/fix-iff-figures.ts.

O site do aluno mostra só texto simples, então o destaque vem escrito no texto:
- enunciado: (“Eles”) logo depois da menção; no HTML, a última ocorrência do termo antes do marcador fica sublinhada
  e o marcador continua visível, igual ao texto;
- alternativa: [sublinhado: “isso”] no fim; no HTML, a última ocorrência do termo fica sublinhada e o marcador sai.
  Com termo repetido, [sublinhado: “que”, em “o carro que se autodirige”] sublinha o termo dentro desse trecho.
Gabarito, imagens e demais campos seguem o estado atual; o texto fica idêntico à sugestão.

Uso: python montar_fase2.py <exportacao.json> <sugestoes-17-iff.json> <pasta-saida>
"""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(__file__))
from montar import BASE_URL, BUCKET, esc, content_hash, fingerprint, plan_digest

ALT_MARK = re.compile(r'\s*\[sublinhado: “([^”]+)”(?:, em “([^”]+)”)?\]\s*$')
ST_MARK = re.compile(r'\((“[^”]+”(?:\s*(?:,|e)\s*“[^”]+”)*)\)')
TERM = re.compile(r'“([^”]+)”')
U0, U1 = '\x01', '\x02'


def para_raw(s):
    """Como para() de montar.py, mas converte as sentinelas em <u>…</u> depois de escapar."""
    return f"<p>{esc(s.strip()).replace(chr(10), '<br>')}</p>".replace(U0, '<u>').replace(U1, '</u>')


def word(term):
    return re.compile(r'(?<!\w)' + re.escape(term) + r'(?!\w)')


def next_word(text, term, start, end):
    m = word(term).search(text, start, end)
    if not m:
        raise SystemExit(f'Termo destacado não encontrado: {term!r}')
    return m


def last_word(text, term, end):
    hits = list(word(term).finditer(text, 0, end))
    if not hits:
        raise SystemExit(f'Termo destacado não encontrado: {term!r}')
    return hits[-1]


def underline(text, spans):
    for s, e in sorted(spans, reverse=True):
        text = text[:s] + U0 + text[s:e] + U1 + text[e:]
    return text


def statement_html(st):
    """Um termo: última ocorrência antes do marcador. Vários (“a”, “b” e “c”): o primeiro na última ocorrência
    antes do marcador e os seguintes na ordem, logo depois do anterior."""
    spans, terms = [], []
    for m in ST_MARK.finditer(st):
        group = TERM.findall(m[1])
        h = last_word(st, group[0], m.start())
        spans.append((h.start(), h.end()))
        for t in group[1:]:
            h = next_word(st, t, h.end(), m.start())
            spans.append((h.start(), h.end()))
        terms += group
    return para_raw(underline(st, spans)), terms


def alt_html(text):
    m = ALT_MARK.search(text)
    if not m:
        return para_raw(text), None
    body = text[:m.start()]
    if m[2]:
        # Marca com contexto, para termo repetido: [sublinhado: “que”, em “o carro que se autodirige”].
        ctx = last_word(body, m[2], len(body))
        h = next_word(body, m[1], ctx.start(), ctx.end())
    else:
        h = last_word(body, m[1], len(body))
    return para_raw(underline(body, [(h.start(), h.end())])), m[1]


def fields(x):
    return {'statement_html': x['statement_html'], 'statement_text': x['statement_text'], 'alternatives': x['alternatives'],
            'image_urls': x['image_urls'], 'correct_answer': x['correct_answer']}


def change(x, after, copies, images, mudanca):
    before = fields(x)
    return {
        'id': x['id'], 'pid': x['provider_question_id'], 'situacao': 'corrigida',
        'lock': {'updatedAt': x['updated_at'], 'fingerprint': fingerprint(before)},
        'subject': x['subject'], 'topic': x['topic'], 'before': before, 'after': after,
        'contentHashBefore': x['content_hash'],
        'contentHashAfterComTopicoAtual': content_hash(x['subject'], x['topic'], after['statement_text'], after['alternatives'], after['correct_answer']),
        'uploads': [],
        'imagesBefore': [{'public_url': i['public_url'], 'position': i['position'], 'source_page': i['source_page']} for i in images],
        'imagesAfter': [],
        'copies': [{'id': c['id'], 'monitorId': c['monitor_id'], 'updatedAt': c['updated_at'], 'textHashBefore': c['text_hash']} for c in copies],
        'defeitos': [], 'mudanca': mudanca, 'motivoRevisao': None,
    }


def plan(changes, fonte, **extra):
    return {'geradoEm': None, 'fonteExportacao': fonte, 'bucket': BUCKET, 'baseUrl': BASE_URL, **extra,
            'changes': changes, 'digest': plan_digest(changes)}


def main(exp_path, sug_path, out):
    exp = json.load(open(exp_path))
    sug = json.load(open(sug_path))
    by_pid = {x['provider_question_id']: x for x in exp['items']}
    copies, images = {}, {}
    for c in exp['copies']:
        copies.setdefault(c['question_bank_item_id'], []).append(c)
    for i in exp['imagesTable'] or []:
        images.setdefault(i['question_bank_item_id'], []).append(i)

    changes, destaques = [], []
    for s in sug:
        x = by_pid[s['pid']]
        if s['correct_answer'] != x['correct_answer']:
            raise SystemExit(f"Gabarito diverge em {s['pid']}")
        if s['image_urls']:
            raise SystemExit(f"Sugestão com imagem não prevista em {s['pid']}")
        labels = [a['label'] for a in s['alternatives']]
        if labels != [a['label'] for a in x['alternatives']]:
            raise SystemExit(f"Rótulos divergem em {s['pid']}")
        old = {a['label']: a for a in x['alternatives']}
        st_html, st_terms = statement_html(s['statement_text'])
        alts = []
        for a in s['alternatives']:
            h, term = alt_html(a['text'])
            if term:
                destaques.append({'pid': s['pid'], 'onde': a['label'], 'termo': term})
            alts.append({'providerId': old[a['label']].get('providerId'), 'label': a['label'], 'text': a['text'],
                         'isCorrect': a['label'] == x['correct_answer'], 'html': h})
        destaques += [{'pid': s['pid'], 'onde': 'enunciado', 'termo': t} for t in st_terms]
        after = {'statement_html': st_html, 'statement_text': s['statement_text'], 'alternatives': alts,
                 'image_urls': [], 'correct_answer': x['correct_answer']}
        if fingerprint(after) == fingerprint(fields(x)):
            raise SystemExit(f"Sem mudança em {s['pid']}")
        changes.append(change(x, after, copies.get(x['id'], []), images.get(x['id'], []),
                              'Fase 2: texto da sugestão aprovada pelo usuário; destaque sublinhado no HTML.'))

    # CO₂ da iff-2015-27: plano à parte, preparado e não aplicado.
    x = by_pid['iff-2015-27']
    sub = lambda t: t.replace('CO2', 'CO₂')
    f = fields(x)
    after = {'statement_html': sub(f['statement_html']), 'statement_text': sub(f['statement_text']),
             'alternatives': [{**a, 'text': sub(a['text']), 'html': sub(a['html'])} for a in f['alternatives']],
             'image_urls': f['image_urls'], 'correct_answer': f['correct_answer']}
    co2 = change(x, after, copies.get(x['id'], []), images.get(x['id'], []), 'Ajuste cosmético: CO2 → CO₂ no enunciado e nas alternativas.')
    co2['imagesAfter'] = co2['imagesBefore']
    co2['contentHashAfterComTopicoAtual'] = content_hash(x['subject'], x['topic'], after['statement_text'], after['alternatives'], after['correct_answer'])

    fonte = {'arquivo': os.path.basename(exp_path), 'exportedAt': exp['exportedAt']}
    os.makedirs(out, exist_ok=True)
    p17 = plan(changes, fonte, sugestoes=os.path.basename(sug_path), destaques=destaques)
    pco2 = plan([co2], fonte, aprovacao='PENDENTE: não aplicar sem aprovação do usuário')
    for name, p in (('plano-17.json', p17), ('plano-co2-2015-27.json', pco2)):
        with open(os.path.join(out, name), 'w') as fh:
            json.dump(p, fh, ensure_ascii=False, indent=1)
    n_co2 = sum(t.count('CO2') for t in [f['statement_text']] + [a['text'] for a in f['alternatives']])
    print(json.dumps({'plano17': len(changes), 'digest17': p17['digest'], 'destaques': len(destaques),
                      'copias17': sum(len(c['copies']) for c in changes),
                      'imagensAntes17': sum(len(c['imagesBefore']) for c in changes),
                      'co2Ocorrencias': n_co2, 'digestCo2': pco2['digest']}, ensure_ascii=False))


if __name__ == '__main__':
    main(*sys.argv[1:4])
