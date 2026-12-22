"""Segmenta cada edição por questão, encontra figuras candidatas e compara o texto da produção com a página.

Saída por edição em trabalho/lotes/AAAA/: segmentos.json, anot/pNNN.png (página com marcações) e pacote.md.
Somente leitura do PDF e dos arquivos locais; não acessa banco nem rede.
Uso: python segmentar.py [ANO ...]
"""
import collections, difflib, glob, json, os, re, sys, unicodedata
import pymupdf
from PIL import Image, ImageDraw, ImageFont
sys.path.insert(0, os.path.dirname(__file__))
from comum import PDF, REL, TRAB, EDICOES, paginas

MARK = re.compile(r'^\s*QUEST[ÃA]O\s*0?(\d{1,2})\b', re.I)
SHARED = re.compile(r'quest(?:ões|oes)\s+(\d{1,2})\s*(?:a|e|até)\s*(\d{1,2})', re.I)


def load_ocr():
    ocr = {}
    for f in glob.glob(os.path.join(TRAB, 'ocr', '*.jsonl')):
        for line in open(f):
            d = json.loads(line)
            m = re.search(r'p(\d{3})\.png', d['file'])
            if m:
                ocr[int(m[1])] = d.get('lines', [])
    return ocr


def merge(rects, tol=6):
    rs = [pymupdf.Rect(r) for r in rects]
    changed = True
    while changed:
        changed = False
        out = []
        for r in rs:
            for o in out:
                if (o + (-tol, -tol, tol, tol)).intersects(r):
                    o.include_rect(r); changed = True; break
            else:
                out.append(pymupdf.Rect(r))
        rs = out
    return rs


def norm_tokens(s):
    s = unicodedata.normalize('NFC', s).replace('-\n', '')
    return re.findall(r'\w+', s.lower())


def page_lines(doc, pno, ocr, use_ocr):
    """Linhas de texto da página em pontos, sem as anotações azuis."""
    g = doc[pno - 1]
    W, H = g.rect.width, g.rect.height
    if use_ocr:
        return [{'t': l['t'], 'bbox': [l['x0'] * W, l['y0'] * H, l['x1'] * W, l['y1'] * H], 'src': 'ocr'} for l in ocr.get(pno, [])]
    annots = [a.rect for a in g.annots()]
    lines = []
    for b in g.get_text('dict')['blocks']:
        for l in b.get('lines', []):
            spans = [s for s in l['spans'] if not any(pymupdf.Rect(s['bbox']).intersects(a) for a in annots)]
            t = ''.join(s['text'] for s in spans).strip()
            if t:
                bb = pymupdf.Rect(spans[0]['bbox'])
                for s in spans[1:]:
                    bb.include_rect(s['bbox'])
                lines.append({'t': t, 'bbox': list(bb), 'src': 'pdf'})
    return lines


def main(anos):
    doc = pymupdf.open(PDF)
    ocr = load_ocr()
    prod = {x['provider_question_id']: x for x in json.load(open(os.path.join(REL, 'entrada', 'producao-readonly.json')))['items']}
    try:
        font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 22)
    except Exception:
        font = ImageFont.load_default()
    for ano in anos:
        pgs = paginas(ano)
        use_ocr = ano == 2019
        out = os.path.join(TRAB, 'lotes', str(ano)); os.makedirs(os.path.join(out, 'anot'), exist_ok=True)
        lines = {p: page_lines(doc, p, ocr, use_ocr) for p in pgs}
        # Cabeçalho/rodapé: linhas e imagens repetidas na mesma posição em muitas páginas.
        rep = collections.Counter()
        for p in pgs:
            for k in {(re.sub(r'\d+', '#', l['t'])[:40], round(l['bbox'][1] / 6)) for l in lines[p]}:
                rep[k] += 1
        thr = max(3, len(pgs) * 0.3)
        img_rep = collections.Counter()
        for p in pgs:
            for i in doc[p - 1].get_image_info():
                img_rep[tuple(round(v / 4) for v in i['bbox'])] += 1
        markers, info = [], {}
        for p in pgs:
            g = doc[p - 1]; W, H = g.rect.width, g.rect.height
            body = [l for l in lines[p] if rep[(re.sub(r'\d+', '#', l['t'])[:40], round(l['bbox'][1] / 6))] < thr]
            hdr = [l['bbox'][3] for l in lines[p] if l not in body and l['bbox'][1] < H * 0.25]
            ftr = [l['bbox'][1] for l in lines[p] if l not in body and l['bbox'][1] > H * 0.75]
            top = max(hdr + [H * 0.06]); bot = min(ftr + [H * 0.95])
            found = {}
            for l in body:
                m = MARK.match(l['t'])
                if m and len(l['t']) < 18:
                    found[int(m[1])] = l['bbox'][1]
            if not use_ocr:  # completa com OCR quando a marca é imagem ou fonte sem texto
                for l in ocr.get(p, []):
                    m = MARK.match(l['t'])
                    if m and len(l['t']) < 18 and int(m[1]) not in found:
                        found[int(m[1])] = l['y0'] * H
            for n, y in found.items():
                markers.append((p, y, n))
            # Figuras candidatas: imagens (inclusive tiras) e desenhos vetoriais fora de cabeçalho e rodapé.
            imgs = [pymupdf.Rect(i['bbox']) for i in g.get_image_info() if img_rep[tuple(round(v / 4) for v in i['bbox'])] < thr]
            imgs = [r for r in imgs if r.y1 > top + 2 and r.y0 < bot - 2 and r.width > 1 and r.height > 1]
            drs = []
            for d in g.get_drawings():
                r = d['rect']
                if r.y0 < top or r.y1 > bot or r.width > W * 0.9:
                    continue
                if r.height < 1.5 and r.width > W * 0.5:
                    continue
                drs.append(r)
            cands = [r for r in merge(imgs + drs, 8) if r.width >= 18 and r.height >= 12]
            # Expande com rótulos curtos próximos (medidas, letras, eixos).
            for _ in range(2):
                for c in cands:
                    for l in body:
                        bb = pymupdf.Rect(l['bbox'])
                        if bb.width < W * 0.35 and (c + (-12, -12, 12, 12)).contains(pymupdf.Point((bb.x0 + bb.x1) / 2, (bb.y0 + bb.y1) / 2)):
                            c.include_rect(bb)
                cands = merge(cands, 2)
            labels = [{'t': (a.info.get('content') or '').strip(), 'y': a.rect.y0} for a in g.annots()]
            info[p] = {'labels': labels, 'top': top, 'bot': bot, 'W': W, 'H': H, 'body': body,
                       'cands': [{'id': f'p{p}c{k + 1}', 'page': p, 'bbox': [round(v, 1) for v in c]} for k, c in enumerate(sorted(cands, key=lambda r: (r.y0, r.x0)))]}
        markers.sort(key=lambda t: (t[0], t[1]))
        nums = [m[2] for m in markers]
        problems = []
        if sorted(nums) != list(range(1, 41)):
            problems.append(f'marcas encontradas: {len(nums)}; faltam {[n for n in range(1, 41) if n not in nums]}; repetidas {[n for n, c in collections.Counter(nums).items() if c > 1]}')
        order = {m[2]: i for i, m in enumerate(markers)}
        segs = {}
        for i, (p, y, n) in enumerate(markers):
            end = markers[i + 1] if i + 1 < len(markers) else (pgs[-1], 10 ** 6, None)
            segs[n] = {'start': [p, round(y, 1)], 'end': [end[0], round(end[1], 1) if end[1] < 10 ** 6 else None]}
        result = {'ano': ano, 'problemas': problems, 'questoes': []}
        shared_ctx = []
        for p in pgs:
            for l in info[p]['body']:
                m = SHARED.search(l['t'])
                if m and re.search(r'responder|resolver|leia|texto|utilize|observe|base', l['t'], re.I):
                    shared_ctx.append({'page': p, 'y': round(l['bbox'][1], 1), 'de': int(m[1]), 'ate': int(m[2]), 'linha': l['t']})
        ed_tokens = ' ' + ' '.join(norm_tokens('\n'.join(l['t'] for p in pgs for l in info[p]['body']))) + ' '
        all_labels = {norm_tokens(l['t']) and ' '.join(norm_tokens(l['t'])) for p in pgs for l in info[p]['labels']}
        for n in range(1, 41):
            pid = f'iff-{ano}-{n:02d}'
            x = prod[pid]
            seg = segs.get(n)
            text_lines, cands, pages, labels = [], [], [], []
            if seg:
                (sp, sy), (ep, ey) = seg['start'], seg['end']
                for p in pgs:
                    if p < sp or p > ep:
                        continue
                    y0 = sy if p == sp else info[p]['top']
                    y1 = (ey if ey is not None else info[p]['bot']) if p == ep else info[p]['bot']
                    if p == ep and ey is not None and ey <= info[p]['top'] + 1 and p != sp:
                        continue
                    pages.append(p)
                    labels += [l['t'] for l in info[p]['labels'] if y0 - 4 <= l['y'] < y1 - 4]
                    for c in info[p]['cands']:
                        cy = c['bbox'][1]
                        if y0 - 4 <= cy < y1 - 4:
                            cands.append(c)
                    for l in info[p]['body']:
                        if y0 - 2 <= l['bbox'][1] < y1 - 2 and not any(pymupdf.Rect(c['bbox']).contains(pymupdf.Rect(l['bbox'])) for c in info[p]['cands']):
                            text_lines.append(l['t'])
            page_text = '\n'.join(text_lines)
            prod_text = x['statement_text'] + '\n' + '\n'.join(f"{a['label'].lower()}) {a['text']}" for a in x['alternatives'])
            a, b = norm_tokens(page_text), norm_tokens(prod_text)
            if a and a[:2] == ['questão', str(n)]:
                a = a[2:]
            sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
            faltam, sobram = [], []
            for op, i1, i2, j1, j2 in sm.get_opcodes():
                if op in ('delete', 'replace'):
                    faltam.append(' '.join(a[i1:i2]))
                if op in ('insert', 'replace'):
                    run = ' '.join(b[j1:j2])
                    if f' {run} ' not in ed_tokens and run not in all_labels:
                        sobram.append(run)
            flat = ' ' + ' '.join(b) + ' '
            rotulos = sorted({l for l in all_labels if l and f' {l} ' in flat and f' {l} ' not in ed_tokens})
            vazias = [al['label'] for al in x['alternatives'] if not al['text'].strip()]
            result['questoes'].append({
                'pid': pid, 'numero': n, 'paginas': pages, 'inicio': seg and seg['start'], 'fim': seg and seg['end'],
                'candidatas': cands, 'contexto_compartilhado': [s for s in shared_ctx if s['de'] <= n <= s['ate']],
                'imagens_atuais': sorted(os.path.basename(f) for f in glob.glob(os.path.join(REL, 'entrada', 'imagens-atuais', f'{pid}-*'))),
                'texto_semelhanca': round(sm.ratio(), 3), 'faltam_na_producao': faltam, 'sobram_na_producao': sobram,
                'alternativas_vazias': vazias, 'rotulos_azuis_no_segmento': labels, 'rotulos_azuis_no_texto_producao': rotulos, 'gabarito': x['correct_answer'], 'texto_pagina': page_text,
            })
        json.dump(result, open(os.path.join(out, 'segmentos.json'), 'w'), ensure_ascii=False, indent=1)
        # Páginas anotadas (100 dpi) para a conferência visual.
        sc = 100 / 72
        for p in pgs:
            pix = doc[p - 1].get_pixmap(dpi=100, annots=False)
            im = Image.frombytes('RGB', (pix.width, pix.height), pix.samples)
            dr = ImageDraw.Draw(im)
            for c in info[p]['cands']:
                b = [v * sc for v in c['bbox']]
                dr.rectangle(b, outline=(220, 0, 0), width=3)
                dr.text((b[0] + 3, b[1] + 2), c['id'].split('c', 1)[1].join(['c', '']), fill=(220, 0, 0), font=font)
            for mp, my, mn in markers:
                if mp == p:
                    dr.line([(0, my * sc), (40, my * sc)], fill=(0, 90, 255), width=6)
                    dr.text((2, my * sc - 26), f'Q{mn}', fill=(0, 90, 255), font=font)
            dr.text((im.width - 120, 8), f'p{p}', fill=(0, 150, 0), font=font)
            im.save(os.path.join(out, 'anot', f'p{p:03d}.png'))
        print(ano, 'marcas', len(markers), 'problemas', problems, 'candidatas', sum(len(info[p]['cands']) for p in pgs))


if __name__ == '__main__':
    main([int(a) for a in sys.argv[1:]] or list(EDICOES))
