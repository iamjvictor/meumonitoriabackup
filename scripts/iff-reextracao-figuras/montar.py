"""Monta os entregáveis a partir das decisões dos lotes: recortes, plano.json, revisao.csv e comparacao.html.

Somente leitura do PDF, da exportação read-only da produção e das decisões; não acessa banco, bucket nem rede.
Uso: python montar.py            (usa todos os lotes com decisoes.json validado)
"""
import csv, hashlib, html, json, os, re, shutil, sys
import pymupdf
sys.path.insert(0, os.path.dirname(__file__))
from comum import PDF, PDF_SHA256, REL, TRAB, DPI, EDICOES, ORDEM_LOTES
from validar_decisoes import validar

BASE_URL = 'https://btchxdymhruljsbtdqll.supabase.co/storage/v1/object/public'
BUCKET = 'question_images'
MARK = re.compile(r'\[\[imagem:(\d+)\]\]')


def esc(s):
    return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')


def para(s):
    return f"<p>{esc(s.strip()).replace(chr(10), '<br>')}</p>"


def build_statement_html(statement, urls):
    """Mesmo algoritmo de buildEditedContent (backend/src/modules/question-bank/review/iff-review.ts)."""
    out, last = '', 0
    for m in MARK.finditer(statement):
        before = statement[last:m.start()]
        if before.strip():
            out += para(before)
        out += f'<p><img src="{esc(urls[int(m[1]) - 1])}"></p>'
        last = m.end()
    rest = statement[last:]
    if rest.strip():
        out += para(rest)
    return out


def statement_text(statement):
    return re.sub(r'\n{3,}', '\n\n', MARK.sub('', statement)).strip()


def content_hash(subject, topic, st, alternatives, correct):
    return hashlib.sha256(json.dumps({'subject': subject, 'topic': topic, 'statementText': st,
                                      'alternatives': [{'label': a['label'], 'text': a['text']} for a in alternatives],
                                      'correctAnswer': correct}, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def fingerprint(row):
    """Impressão digital dos campos que o plano altera; serve de trava otimista."""
    return hashlib.sha256(json.dumps({'statementHtml': row['statement_html'], 'statementText': row['statement_text'],
                                      'alternatives': row['alternatives'], 'imageUrls': row['image_urls'],
                                      'correctAnswer': row['correct_answer']}, ensure_ascii=False, separators=(',', ':'), sort_keys=True).encode()).hexdigest()


def sort_keys(v):
    if isinstance(v, dict):
        return {k: sort_keys(v[k]) for k in sorted(v)}
    if isinstance(v, list):
        return [sort_keys(x) for x in v]
    return v


def plan_digest(changes):
    return hashlib.sha256(json.dumps(sort_keys(changes), ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def reorder(decision):
    """Ordem final das figuras: marcadores do enunciado, depois alternativas A..E. Renumera os marcadores."""
    figs = decision['figuras']
    en, alts = decision['enunciado'], dict(decision['alternativas'])
    order = [int(m) for m in MARK.findall(en)] + [int(m) for L in 'ABCDE' for m in MARK.findall(alts[L])]
    new = {old: i + 1 for i, old in enumerate(order)}
    en = MARK.sub(lambda m: f'[[imagem:{new[int(m[1])]}]]', en)
    alts = {L: MARK.sub(lambda m: f'[[imagem:{new[int(m[1])]}]]', t) for L, t in alts.items()}
    return [figs[o - 1] for o in order], en, alts


def build_after(x, decision, fig_assets):
    """fig_assets: lista (na ordem final) de dicts {url, page, sha, key|None}."""
    urls = [a['url'] for a in fig_assets]
    figs, en, alts = decision['figuras'], decision['enunciado'], decision['alternativas']
    alt_imgs = {}
    for L in 'ABCDE':
        ms = [int(m) for m in MARK.findall(alts[L])]
        if ms:
            alt_imgs[L] = ms
    body = build_statement_html(en, urls)
    for L in 'ABCDE':
        for m in alt_imgs.get(L, []):
            body += f'<p><img src="{esc(urls[m - 1])}" alt="Alternativa {L}"></p>'
    st = statement_text(en)
    alternatives = []
    for L in 'ABCDE':
        if L in alt_imgs:
            text = f'Figura da alternativa {L}'
            h = ''.join(f'<p><img src="{esc(urls[m - 1])}" alt="Alternativa {L}"></p>' for m in alt_imgs[L])
        else:
            text = alts[L].strip()
            h = para(text)
        alternatives.append({'providerId': None, 'label': L, 'text': text, 'isCorrect': L == x['correct_answer'], 'html': h})
    return {'statement_html': body, 'statement_text': st, 'alternatives': alternatives, 'image_urls': urls,
            'correct_answer': x['correct_answer']}


def main():
    assert hashlib.sha256(open(PDF, 'rb').read()).hexdigest() == PDF_SHA256
    doc = pymupdf.open(PDF)
    exp = json.load(open(os.path.join(REL, 'entrada', 'producao-readonly.json')))
    prod = {x['provider_question_id']: x for x in exp['items']}
    for x in exp['items']:
        for i, u in enumerate(x['image_urls'], 1):
            URL_ATUAL.setdefault(u, (x['provider_question_id'], i))
    imgrows = {}
    for r in exp['imagesTable'] or []:
        imgrows.setdefault(r['question_bank_item_id'], []).append(r)
    copies = {}
    for c in exp['copies']:
        copies.setdefault(c['question_bank_item_id'], []).append(c)
    figdir = os.path.join(REL, 'figuras'); os.makedirs(figdir, exist_ok=True)
    cmpdir = os.path.join(REL, 'comparacao'); [os.makedirs(os.path.join(cmpdir, s), exist_ok=True) for s in ('paginas', 'antes')]
    lotes, rows, changes, review, cmp_sections, counts = [], [], [], [], [], {}
    for ano in ORDEM_LOTES:
        f = os.path.join(TRAB, 'lotes', str(ano), 'decisoes.json')
        if not os.path.exists(f):
            continue
        dec = json.load(open(f))
        seg = json.load(open(os.path.join(TRAB, 'lotes', str(ano), 'segmentos.json')))
        labels = {q['pid']: q['rotulos_azuis_no_segmento'] for q in seg['questoes']}
        erros = validar(ano, dec, prod, labels)
        if erros:
            print(f'{ano}: decisões inválidas, lote ignorado ({len(erros)} erros)'); continue
        lotes.append(ano); counts[ano] = {}
        segq = {q['pid']: q for q in seg['questoes']}
        for q in sorted(dec['questoes'], key=lambda q: q['pid']):
            pid = q['pid']; x = prod[pid]; sit = q['situacao']
            counts[ano][sit] = counts[ano].get(sit, 0) + 1
            assets, after = [], None
            if sit != 'ok' and q.get('enunciado') is not None:
                figs, en, alts = reorder(q)
                q2 = dict(q, figuras=figs, enunciado=en, alternativas=alts)
                for k, fg in enumerate(figs, 1):
                    if fg['origem'] == 'atual':
                        url = x['image_urls'][fg['indice'] - 1]
                        old = next((r for r in imgrows.get(x['id'], []) if r['public_url'] == url), None)
                        assets.append({'url': url, 'page': old and old['source_page'], 'origem': 'atual', 'indice': fg['indice']})
                    else:
                        pix = doc[fg['pagina'] - 1].get_pixmap(dpi=DPI, clip=pymupdf.Rect(fg['bbox']), annots=False)
                        data = pix.tobytes('png'); sha = hashlib.sha256(data).hexdigest()
                        n = int(pid[-2:]); name = f'{pid}-{k}.png'
                        open(os.path.join(figdir, name), 'wb').write(data)
                        key = f'iff/{ano}/q{n:02d}/{sha}.png'
                        RECORTES[sha] = f'figuras/{name}'
                        assets.append({'url': f'{BASE_URL}/{BUCKET}/{key}', 'page': fg['pagina'], 'origem': 'recorte', 'sha256': sha,
                                       'key': key, 'arquivo': f'figuras/{name}', 'bbox': fg['bbox'], 'alternativa': fg['alternativa'],
                                       'largura': pix.width, 'altura': pix.height})
                after = build_after(x, q2, assets)
            before = {k: x[k] for k in ('statement_html', 'statement_text', 'alternatives', 'image_urls', 'correct_answer')}
            changed = sit == 'corrigida' and after is not None and fingerprint(after) != fingerprint(before)
            if sit == 'corrigida' and not changed:
                print(f'{pid}: marcada corrigida mas o resultado é idêntico ao atual'); sit = 'ok'; counts[ano]['corrigida'] -= 1; counts[ano]['ok'] = counts[ano].get('ok', 0) + 1
            entry = {'id': x['id'], 'pid': pid, 'situacao': sit, 'lock': {'updatedAt': x['updated_at'], 'fingerprint': fingerprint(before)},
                     'subject': x['subject'], 'topic': x['topic'], 'before': before, 'after': after,
                     'contentHashBefore': x['content_hash'],
                     'contentHashAfterComTopicoAtual': after and content_hash(x['subject'], x['topic'], after['statement_text'], after['alternatives'], x['correct_answer']),
                     'uploads': [{k: a[k] for k in ('key', 'sha256', 'arquivo')} for a in assets if a['origem'] == 'recorte'],
                     'imagesBefore': [{k: r[k] for k in ('public_url', 'position', 'source_page')} for r in sorted(imgrows.get(x['id'], []), key=lambda r: r['position'])],
                     'imagesAfter': after and [{'public_url': a['url'], 'position': i + 1, 'source_page': a['page']} for i, a in enumerate(assets)],
                     'copies': [{'id': c['id'], 'monitorId': c['monitor_id'], 'updatedAt': c['updated_at'], 'textHashBefore': c['text_hash']} for c in copies.get(x['id'], [])],
                     'defeitos': q['defeitos'], 'mudanca': q.get('mudanca'), 'motivoRevisao': q.get('motivo_revisao')}
            if sit == 'corrigida':
                changes.append(entry)
            elif sit == 'revisao_humana':
                review.append(entry)
            sq = segq[pid]
            rows.append({'questao': pid, 'edicao': ano, 'numero': int(pid[-2:]), 'paginas': ' '.join(map(str, q.get('paginas') or sq['paginas'])),
                         'figuras_esperadas': q.get('figuras_na_prova'), 'figuras_antes': len(x['image_urls']),
                         'figuras_depois': len(after['image_urls']) if (after and sit == 'corrigida') else len(x['image_urls']),
                         'defeito': ';'.join(q['defeitos']), 'mudanca': (q.get('mudanca') or '') if sit != 'ok' else '',
                         'situacao': sit, 'motivo_revisao': q.get('motivo_revisao') or '', 'observacao_gabarito': q.get('observacao_gabarito') or '',
                         'muda_texto': bool(after) and sit == 'corrigida' and (after['statement_text'] != x['statement_text'] or [a['text'] for a in after['alternatives']] != [a['text'] for a in x['alternatives']]),
                         'copias_monitor': len(copies.get(x['id'], []))})
            if sit != 'ok':
                cmp_sections.append((ano, pid, x, after, assets, q, sq))
    # revisao.csv
    cols = ['questao', 'edicao', 'numero', 'paginas', 'figuras_esperadas', 'figuras_antes', 'figuras_depois', 'defeito', 'mudanca',
            'situacao', 'motivo_revisao', 'observacao_gabarito', 'muda_texto', 'copias_monitor']
    with open(os.path.join(REL, 'revisao.csv'), 'w', newline='') as fh:
        w = csv.DictWriter(fh, fieldnames=cols); w.writeheader(); [w.writerow(r) for r in sorted(rows, key=lambda r: r['questao'])]
    # plano.json
    plan = {'geradoEm': exp['exportedAt'], 'fonteExportacao': 'entrada/producao-readonly.json', 'pdfSha256': PDF_SHA256,
            'lotes': lotes, 'bucket': BUCKET, 'baseUrl': BASE_URL, 'changes': changes, 'revisaoHumana': review}
    plan['digest'] = plan_digest(changes)
    json.dump(plan, open(os.path.join(REL, 'plano.json'), 'w'), ensure_ascii=False, indent=1)
    write_comparison(doc, cmp_sections, cmpdir)
    tot = {s: sum(c.get(s, 0) for c in counts.values()) for s in ('ok', 'corrigida', 'revisao_humana')}
    json.dump({'lotes': counts, 'total': tot, 'questoes': len(rows), 'mudancas': len(changes),
               'mudam_texto': sum(r['muda_texto'] for r in rows), 'recortes': sum(len(c['uploads']) for c in changes),
               'digest': plan['digest']}, open(os.path.join(REL, 'contagens.json'), 'w'), ensure_ascii=False, indent=1)
    print('lotes', lotes, 'questoes', len(rows), tot, 'mudanças', len(changes), 'digest', plan['digest'])


def local_src(url, x, cmpdir):
    """Caminho local (relativo a REL) de uma URL de imagem: recorte novo ou imagem atual da produção."""
    if '/iff/' in url and url.rsplit('/', 1)[-1].split('.')[0] in RECORTES:
        return RECORTES[url.rsplit('/', 1)[-1].split('.')[0]]
    pid, idx = URL_ATUAL.get(url, (None, None))
    if pid:
        src = [f for f in os.listdir(os.path.join(REL, 'entrada', 'imagens-atuais')) if f.startswith(f'{pid}-{idx}.')]
        if src:
            if not os.path.exists(os.path.join(cmpdir, 'antes', src[0])):
                shutil.copy(os.path.join(REL, 'entrada', 'imagens-atuais', src[0]), os.path.join(cmpdir, 'antes', src[0]))
            return f'comparacao/antes/{src[0]}'
    return url


def render_final(f, x, cmpdir):
    """HTML final (enunciado com imagens no lugar e alternativas), com as imagens apontando para arquivos locais."""
    fix = lambda h: re.sub(r'src="([^"]+)"', lambda m: f'src="{esc(local_src(html.unescape(m[1]), x, cmpdir))}"', h)
    alts = ''.join(f'<div class="alt"><b>{esc(a["label"])})</b> {fix(a.get("html") or esc(a["text"]))}</div>' for a in f['alternatives'])
    return f'<div class="final">{fix(f["statement_html"])}{alts}</div>'


RECORTES, URL_ATUAL = {}, {}


def write_comparison(doc, sections, cmpdir):
    parts = ['<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>IFF: comparação antes e depois</title><style>',
             'body{font-family:Arial,sans-serif;margin:16px;color:#222}section{border-top:3px solid #888;padding:10px 0;margin-top:18px}',
             '.g{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}.g>div{border:1px solid #ccc;padding:8px;overflow:auto}',
             'img{max-width:100%;border:1px solid #ddd;margin:4px 0}.pg img{max-width:100%}.t{white-space:pre-wrap;font-size:13px}',
             'h3{margin:4px 0}.tag{display:inline-block;background:#eee;border-radius:4px;padding:1px 6px;margin:2px;font-size:12px}',
             '.rev{background:#fff3cd}.final p{margin:6px 0}.alt{margin:4px 0 4px 8px}</style><h1>IFF: questões alteradas e em revisão humana</h1>',
             '<p>Para cada questão: a página original (sem os rótulos azuis), o que a produção mostra hoje e como fica depois. Estático, sem scripts.</p>']
    for ano, pid, x, after, assets, q, sq in sections:
        pgs = q.get('paginas') or sq['paginas']
        for p in pgs:
            out = os.path.join(cmpdir, 'paginas', f'p{p:03d}.jpg')
            if not os.path.exists(out):
                doc[p - 1].get_pixmap(dpi=90, annots=False).save(out, jpg_quality=80)
        before_imgs = []
        for i in range(len(x['image_urls'])):
            src = [f for f in os.listdir(os.path.join(REL, 'entrada', 'imagens-atuais')) if f.startswith(f'{pid}-{i + 1}.')]
            if src:
                if not os.path.exists(os.path.join(cmpdir, 'antes', src[0])):
                    shutil.copy(os.path.join(REL, 'entrada', 'imagens-atuais', src[0]), os.path.join(cmpdir, 'antes', src[0]))
                before_imgs.append(f'comparacao/antes/{src[0]}')
        alt_b = '\n'.join(f"{a['label']}) {a['text']}" for a in x['alternatives'])
        cls = ' class="rev"' if q['situacao'] == 'revisao_humana' else ''
        parts.append(f'<section{cls} id="{pid}"><h2>{pid} <span class="tag">{q["situacao"]}</span>' +
                     ''.join(f'<span class="tag">{esc(d)}</span>' for d in q['defeitos']) + '</h2>' +
                     f'<p>{esc(q.get("mudanca") or "")}{(" Motivo da revisão: " + esc(q["motivo_revisao"])) if q.get("motivo_revisao") else ""}</p><div class="g">')
        parts.append('<div class="pg"><h3>Página original</h3>' + ''.join(f'<p>p{p}</p><img src="comparacao/paginas/p{p:03d}.jpg">' for p in pgs) + '</div>')
        parts.append('<div><h3>Antes (produção)</h3>' + ''.join(f'<img src="{s}">' for s in before_imgs) +
                     f'<div class="t">{esc(x["statement_text"])}\n\n{esc(alt_b)}</div></div>')
        if after:
            parts.append(f'<div><h3>Depois (como o aluno verá)</h3>{render_final(after, x, cmpdir)}</div>')
        else:
            parts.append('<div><h3>Depois</h3><p>Sem sugestão aplicável; fica como está até a revisão humana.</p></div>')
        parts.append('</div></section>')
    open(os.path.join(REL, 'comparacao.html'), 'w').write('\n'.join(parts) + '</html>\n')


if __name__ == '__main__':
    main()
