"""E4: extração local e determinística de provas antigas (PDF) para staging, fora do banco.

Sem modelo e sem serviço externo: PyMuPDF lê o texto com posição; perfis por layout segmentam questões, alternativas,
gabarito e figuras. Enunciados só vão para arquivos locais 0600.

Uso (venv com pymupdf):
  python -I extrair_provas.py --raiz <provas-antigas> --saida <provas-antigas/extraidas> --perfil ita --arquivos ita/2014/...
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sys
import unicodedata
from dataclasses import dataclass, field

try:  # import tardio só para os testes de texto puro não exigirem PyMuPDF
    import fitz  # type: ignore
except ImportError:  # pragma: no cover
    fitz = None

VERSAO = 'E4-2'

# ---------- normalização ----------
LIGATURES = {'\x1b': 'ff', '\x1c': 'fi', '\x1d': 'fl', '\x1e': 'ffi', '\x1f': 'ffl', '\x0b': 'ff', '\x0c': 'fi', '\x0e': 'ffi', '\x0f': 'ffl',
             'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl'}
# Acentos "soltos" do LaTeX (OT1): sinal de espaçamento antes da letra.
SPACING_ACCENTS = {'´': '́', '`': '̀', '˜': '̃', 'ˆ': '̂', '¨': '̈', '¸': '̧'}


def normalize(text: str) -> str:
    for src, dst in LIGATURES.items():
        text = text.replace(src, dst)

    def accent(match: re.Match) -> str:
        mark, letter = match.group(1), match.group(2)
        if mark == '¸':  # cedilha vem depois da letra no OT1 ("¸c")
            return letter + SPACING_ACCENTS[mark]
        return ('i' if letter == 'ı' else 'I' if letter == 'İ' else letter) + SPACING_ACCENTS[mark]

    text = re.sub(r'([´`˜ˆ¨¸])\s?([A-Za-zı])', accent, text)
    text = text.replace('ı', 'i')
    text = unicodedata.normalize('NFC', text)
    return re.sub(r'[ \t ]+', ' ', text).strip()


def fold(text: str) -> str:
    return ''.join(c for c in unicodedata.normalize('NFKD', text) if not unicodedata.combining(c)).lower()


# ---------- linhas com posição ----------
@dataclass
class Line:
    page: int
    x0: float
    y0: float
    x1: float
    y1: float
    text: str
    fonts: tuple = ()
    spans: tuple = ()  # (x0, x1, texto normalizado) para achar a posição de cada marcador numa linha com vários


MATH_FONTS = re.compile(r'CMMI|CMSY|CMEX|MSBM|Symbol|MT ?Extra|Math', re.I)


def page_lines(page, page_index: int, split_gap: float = 18) -> list[Line]:
    """Linhas com posição. Uma linha do PDF com um vão horizontal grande (> split_gap pt) vira duas: em página de duas
    colunas o PDF às vezes junta a linha da esquerda com a da direita."""
    out: list[Line] = []
    for block in page.get_text('rawdict')['blocks']:
        for line in block.get('lines', []):
            pieces: list[list] = [[]]  # cada pedaço: lista de (span, caracteres)
            last_x1 = None
            for span in line['spans']:
                current: list = []
                for ch in span['chars']:
                    if last_x1 is not None and ch['c'].strip() and ch['bbox'][0] - last_x1 > split_gap:
                        if current:
                            pieces[-1].append((span, current))
                        pieces.append([])
                        current = []
                    current.append(ch)
                    if ch['c'].strip():
                        last_x1 = ch['bbox'][2]
                if current:
                    pieces[-1].append((span, current))
            for piece in pieces:
                spans = tuple((''.join(ch['c'] for ch in chars), tuple(ch['bbox'][0] for ch in chars)) for _, chars in piece if ''.join(ch['c'] for ch in chars).strip())
                if not spans:
                    continue
                raw = ''.join(text for text, _ in spans)
                text = normalize(raw)
                if not text:
                    continue
                boxes = [ch['bbox'] for _, chars in piece for ch in chars if ch['c'].strip()] or [ch['bbox'] for _, chars in piece for ch in chars]
                x0 = min(b[0] for b in boxes); x1 = max(b[2] for b in boxes)
                y0 = line['bbox'][1]; y1 = line['bbox'][3]
                fonts = tuple(sorted({span['font'] for span, _ in piece}))
                out.append(Line(page_index, x0, y0, x1, y1, text, fonts, spans))
    # Ordem de leitura: linha visual (tolerância 3 pt) e depois x.
    out.sort(key=lambda line: (round(line.y0 / 3), line.x0))
    return merge_row_fragments(out, page.rect.width / 2)


def merge_row_fragments(lines: list[Line], mid: float | None = None, max_gap: float = 15) -> list[Line]:
    """Junta pedaços da mesma linha visual separados por pouco espaço (PDFs que quebram a linha no meio da palavra)."""
    merged: list[Line] = []
    for line in lines:
        prev = merged[-1] if merged else None
        small = bool(prev) and (line.y1 - line.y0) < 0.75 * (prev.y1 - prev.y0)
        raised = bool(prev) and small and line.y1 < prev.y1 - 1.5 and line.x0 > prev.x0
        crosses = mid is not None and prev is not None and prev.x0 < mid - 20 <= line.x0 and line.x0 - prev.x1 > 3  # não junta as duas colunas
        if prev and not crosses and prev.page == line.page and abs(prev.y0 - line.y0) <= 4.5 and (-2 if not raised else -15) <= line.x0 - prev.x1 < max_gap:
            gap = line.x0 - prev.x1
            # expoente: pedaço menor colado e com a base mais alta que a do anterior (10− + 12 → 10^−12 fica 10−^12)
            if raised and gap < 1.5:
                joiner = (('^', (prev.x1,)),)
            else:
                joiner = ((' ', (prev.x1,)),) if gap >= 1.5 else ()
            spans = prev.spans + joiner + line.spans
            raw = ''.join(text for text, _ in spans)
            merged[-1] = Line(prev.page, prev.x0, min(prev.y0, line.y0), line.x1, max(prev.y1, line.y1), normalize(raw),
                              tuple(sorted(set(prev.fonts) | set(line.fonts))), spans)
            continue
        merged.append(line)
    return merged


# ---------- perfis ----------
@dataclass
class Profile:
    name: str
    question: re.Pattern           # início de questão; grupo 1 = número, grupo 2 (opcional) = resto da linha
    alternative: re.Pattern        # marcador de alternativa; grupo 1 = letra
    noise: list[re.Pattern] = field(default_factory=list)
    question_max_x: float | None = None  # número da questão só na margem esquerda
    page_number_margin: float | None = None  # número sozinho a essa distância do topo/rodapé = número de página
    letters: str = 'ABCDE'  # alternativas esperadas (EEAR: A–D)


LETTER_FIX = {'0': 'C', 'O': 'C', 'G': 'C', 'Е': 'E', 'А': 'A', 'В': 'B', 'С': 'C', '•': '?'}  # só alcançado pelo perfil OCR, cujo padrão aceita esses caracteres

PROFILES = {
    'ita': Profile('ita', re.compile(r'^Quest[aã]o\s+(\d{1,2})\s*\.\s*(.*)$'), re.compile(r'(?:(?<=\s)|^)([A-E])\s*\(\s*(?:\)|$)'),
                   [], page_number_margin=60),
    'ita_ocr': Profile('ita_ocr', re.compile(r'^Quest[aã]o\s+(\d{1,2})\s*[.,]\s*(.*)$'),
                       re.compile(r'(?:(?<=\s)|^)([A-E0OGЕАВС•])\s*\(\s*\)'), [], page_number_margin=60),
    'eear': Profile('eear', re.compile(r'^(\d{2,3})\s*[–-]\s*(.*)$'), re.compile(r'(?:(?<=\s)|^)([a-d])\)'),
                    [re.compile(r'^Página \d+$')], question_max_x=None, page_number_margin=50, letters='ABCD'),
    'espcex': Profile('espcex', re.compile(r'^(\d{1,2})(?:\s+(.*))?$'), re.compile(r'(?:(?<=\s)|^)\[([A-E])\]'),
                      [re.compile(r'^Pág\. ?\d+$'), re.compile(r'^Provas de .* – Modelo [A-Z]$')], question_max_x=56),
}


@dataclass
class Question:
    numero: int
    pages: list[int]
    start: tuple[int, float]
    lines: list[Line] = field(default_factory=list)
    stem: list[str] = field(default_factory=list)
    alts: dict[str, list[str]] = field(default_factory=dict)
    math: bool = False
    base_text: str = ''
    issues: list[str] = field(default_factory=list)
    loose: list = field(default_factory=list)  # linhas soltas depois da última alternativa (texto-base da próxima)


def split_alternatives(text: str, pattern: re.Pattern) -> list[tuple[str | None, str]]:
    """Linha com uma ou mais alternativas ("A ( ) x. B ( ) y.") → [(letra, texto)]; prefixo sem marcador vem com letra None."""
    marks = list(pattern.finditer(text))
    if not marks:
        return [(None, text)]
    parts: list[tuple[str | None, str]] = []
    if marks[0].start() > 0 and text[:marks[0].start()].strip():
        parts.append((None, text[:marks[0].start()].strip()))
    for i, mark in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        parts.append((LETTER_FIX.get(mark.group(1), mark.group(1)).upper(), text[mark.end():end].strip()))
    return parts


def question_start(line: Line, profile: Profile, expected: int | None):
    match = profile.question.match(line.text)
    if not match or (profile.question_max_x is not None and line.x0 > profile.question_max_x):
        return None
    numero = int(match.group(1))
    if expected is not None and numero != expected:
        return None  # numeração tem de ser sequencial: evita confundir número no texto com início de questão
    rest = match.group(2) if match.lastindex and match.lastindex >= 2 and match.group(2) else ''
    return numero, rest


def segment(lines: list[Line], profile: Profile) -> tuple[list[Question], list[dict]]:
    """Separa as linhas por questão (ordem de leitura); o texto de cada questão é montado por geometria em build_question."""
    questions: list[Question] = []
    loose: list[Line] = []
    current: Question | None = None
    base_text = ''
    for line in lines:
        if any(p.match(line.text) for p in profile.noise) and not question_start(line, profile, None):
            continue
        if profile.page_number_margin and re.fullmatch(r'\d{1,3}', line.text) and (line.y0 < profile.page_number_margin - 30 or line.y0 > 842 - profile.page_number_margin):
            continue
        start = question_start(line, profile, current.numero + 1 if current else None)
        if start:
            numero, rest = start
            if current:
                loose = build_question(current, profile)
            block = '\n'.join(item.text for item in loose)
            if len(block) >= 80:  # rótulo de figura ou sobra curta não substitui o texto-base
                base_text = block
            loose = []
            current = Question(numero, [line.page], (line.page, line.y0), base_text=base_text)
            if rest:
                current.lines.append(Line(line.page, line.x0, line.y0, line.x1, line.y1, rest, line.fonts))
            questions.append(current)
            continue
        if current is None:
            loose.append(line)
            continue
        current.lines.append(line)
        if line.page not in current.pages:
            current.pages.append(line.page)
    if current:
        build_question(current, profile)
    return questions, [{'numero': q.numero, 'motivo': issue} for q in questions for issue in q.issues]


def marker_x(line: Line, profile: Profile, k: int) -> float:
    """x do k-ésimo marcador da linha, pela posição do caractere no PDF (texto cru da linha inteira)."""
    raw = ''.join(text for text, _ in line.spans)
    xs = [x for _, positions in line.spans for x in positions]
    marks = list(profile.alternative.finditer(raw))
    if k < len(marks) and len(xs) == len(raw):
        index = marks[k].start(1)
        if index > 0 and raw[index - 1] == '[':
            index -= 1
        return xs[index]
    return line.x0 + k * 0.01


def join_stacked(pieces: list[Line]) -> list[str]:
    """Fração empilhada (numerador sobre denominador, textos curtos, mesma coluna) vira "a/b"."""
    out: list[str] = []
    i = 0
    while i < len(pieces):
        a = pieces[i]
        b = pieces[i + 1] if i + 1 < len(pieces) else None
        if b and a.page == b.page and 0 <= b.y0 - a.y0 <= 18 and len(a.text) <= 15 and len(b.text) <= 15 \
                and min(a.x1, b.x1) - max(a.x0, b.x0) > 0.4 * min(a.x1 - a.x0, b.x1 - b.x0):
            out.append(f'{a.text}/{b.text}')
            i += 2
            continue
        out.append(a.text)
        i += 1
    return out


def build_question(q: Question, profile: Profile) -> list[Line]:
    """Enunciado e alternativas por geometria. Cada linha sem marcador depois do 1º marcador (ou logo acima dele, como o
    numerador de uma fração) vai para o marcador mais próximo na vertical, na mesma coluna; o marcador de cima tem
    preferência (continuação de linha). Linhas soltas depois da última alternativa voltam como texto-base da próxima."""
    markers: list[tuple[str, Line]] = []
    plain: list[tuple[int, Line]] = []
    for index, line in enumerate(q.lines):
        q.math = q.math or any(MATH_FONTS.search(font) for font in line.fonts)
        parts = split_alternatives(line.text, profile.alternative)
        if parts[0][0] is None:
            if len(parts) == 1:
                plain.append((index, line))
                continue
            plain.append((index, Line(line.page, line.x0, line.y0, line.x1, line.y1, parts[0][1], line.fonts)))
            parts = parts[1:]
        for k, (letter, text) in enumerate(parts):
            if letter == '?':  # marcador ilegível no OCR: recebe a primeira letra que ainda falta
                letter = next((c for c in profile.letters if c not in q.alts), '?')
                q.issues.append('marcador inferido (OCR)')
            if letter in q.alts:
                q.issues.append(f'alternativa {letter} repetida')
                continue
            q.alts[letter] = [text] if text else []
            x = marker_x(line, profile, k)
            markers.append((letter, Line(line.page, x, line.y0, line.x1, line.y1, text, line.fonts)))
    if not markers:
        q.stem = [line.text for _, line in plain]
        return []
    first_index = next(i for i, line in enumerate(q.lines) if profile.alternative.search(line.text))
    first = markers[0][1]
    last = markers[-1][1]
    loose: list[Line] = []
    complete = sorted(q.alts) == list(profile.letters)
    extra: dict[str, list[Line]] = {}
    for index, line in plain:
        near_first = line.page == first.page and first.y0 - 9 <= line.y0 < first.y0 and line.x0 >= first.x0 + 8
        if index < first_index and not near_first:
            q.stem.append(line.text)
            continue
        below_last = (line.page, line.y0) > (last.page, last.y1 + 14)
        if complete and below_last and (line.page != last.page or line.y0 - last.y1 > 14):
            loose.append(line)
            continue
        same_page = [(letter, m) for letter, m in markers if m.page == line.page] or markers
        column = [(letter, m) for letter, m in same_page if m.x0 <= line.x0 + 4] or same_page
        center = (line.y0 + line.y1) / 2

        def cost(item):
            m = item[1]
            mc = (m.y0 + m.y1) / 2
            return (center - mc) if mc <= center else (mc - center) * 1.6
        best = min(column, key=cost)[1]
        # Marcadores na mesma linha visual do melhor: fica com o mais à direita entre os que estão à esquerda da linha.
        row = [item for item in column if item[1].page == best.page and abs(item[1].y0 - best.y0) <= 4]
        letter = max(row, key=lambda item: item[1].x0)[0]
        extra.setdefault(letter, []).append(line)
    for letter, pieces in extra.items():
        q.alts[letter].extend(join_stacked(sorted(pieces, key=lambda l: (l.page, l.y0, l.x0))))
    q.loose = loose
    return loose


# ---------- gabarito ----------
def parse_answer_grid(words: list[tuple], header_pattern: re.Pattern) -> dict[str, dict[int, str]]:
    """Grade de gabarito (números e letras em colunas sob cabeçalhos). Retorna {cabeçalho: {número: letra|'anulada'}}."""
    headers = sorted([(w[0], w[1], w[4]) for w in words if header_pattern.fullmatch(w[4])], key=lambda h: h[0])
    if not headers:
        return {}
    header_y = min(h[1] for h in headers)
    cells = [w for w in words if w[1] > header_y + 5 and (re.fullmatch(r'\d{1,3}', w[4]) or re.fullmatch(r'[A-E]|X|\(?\*\)?|ANULADA|Anulada|NULA', w[4]))]
    columns: dict[str, list[tuple]] = {h[2]: [] for h in headers}
    for cell in cells:
        owner = [h for h in headers if h[0] - 25 <= cell[0]]
        if owner:
            columns[owner[-1][2]].append(cell)
    out: dict[str, dict[int, str]] = {}
    for name, items in columns.items():
        nums = [c for c in items if c[4].isdigit()]
        lets = [c for c in items if not c[4].isdigit()]
        answers: dict[int, str] = {}
        for num in nums:
            # letra à direita na mesma linha (tolerância de 4 pt: em alguns PDFs a letra fica 2–3 pt acima do número)
            nxt = [c for c in lets if c[0] > num[0] and abs(c[1] - num[1]) <= 4]
            if nxt:
                letter = min(nxt, key=lambda c: c[0])[4]
                answers[int(num[4])] = letter if re.fullmatch(r'[A-E]', letter) else 'anulada'
        out[name] = answers
    return out


# ---------- figuras ----------
FIG_PAD = 6  # pt de folga no recorte (rótulos encostados na figura)


def figures_for(doc, question: Question, next_start: tuple[int, float] | None) -> list[dict]:
    """Figuras na faixa da questão: imagens raster e grupos de desenho vetorial. Descarta molduras (desenho que cobre a
    maior parte da página ou da coluna — caixas/linhas do layout) e recortes minúsculos."""
    figs = []
    for page_index in question.pages:
        page = doc[page_index]
        top = question.start[1] if page_index == question.start[0] else 0
        bottom = next_start[1] if next_start and next_start[0] == page_index else page.rect.height
        page_area = page.rect.width * page.rect.height

        def keep(x0, y0, x1, y1):
            w, h = x1 - x0, y1 - y0
            return w >= 12 and h >= 12 and w * h <= 0.45 * page_area and h <= 0.8 * page.rect.height

        def padded(x0, y0, x1, y1):
            return [round(v, 1) for v in (max(0, x0 - FIG_PAD), max(0, y0 - FIG_PAD), min(page.rect.width, x1 + FIG_PAD), min(page.rect.height, y1 + FIG_PAD))]
        for info in page.get_image_info():
            x0, y0, x1, y1 = info['bbox']
            if y1 > top and y0 < bottom and keep(x0, y0, x1, y1):
                figs.append({'pagina': page_index + 1, 'tipo': 'imagem', 'bbox': padded(x0, y0, x1, y1)})
        # desenho: só caminhos pequenos/médios (não molduras), dentro da faixa da questão
        drawn = [d['rect'] for d in page.get_drawings()
                 if d['rect'].y1 > top and d['rect'].y0 < bottom and d['rect'].width > 3 and d['rect'].height > 3
                 and d['rect'].width * d['rect'].height < 0.3 * page_area]
        if len(drawn) >= 3:
            x0 = min(r.x0 for r in drawn); y0 = max(top - 2, min(r.y0 for r in drawn))
            x1 = max(r.x1 for r in drawn); y1 = min(bottom, max(r.y1 for r in drawn))
            if keep(x0, y0, x1, y1):
                figs.append({'pagina': page_index + 1, 'tipo': 'desenho', 'bbox': padded(x0, y0, x1, y1)})
    return figs


# ---------- registro ----------
def question_id(escola: str, edicao: str, dia: str, numero: int) -> str:
    return 'pa-' + hashlib.sha256(f'{escola}|{edicao}|{dia}|{numero}'.encode()).hexdigest()[:16]


def to_record(q: Question, meta: dict, materia: str, gabarito: str | None, figs: list[dict]) -> dict:
    alts = {letter: normalize(' '.join(parts)) for letter, parts in sorted(q.alts.items())}
    flags = []
    if sorted(alts) != list(meta.get('letras', 'ABCDE')):
        flags.append('alternativas_incompletas')
    if any(not text for text in alts.values()):
        flags.append('alternativa_vazia')
    if q.math:
        flags.append('formula_linearizada')
    if figs:
        flags.append('figura')
    if gabarito is None:
        flags.append('gabarito_ausente')
    elif meta.get('gabarito_status', 'definitivo') not in ('definitivo', 'definitivo (oficial no caderno)'):
        flags.append('gabarito_conferir')
    if len(q.base_text) > 4000:
        flags.append('texto_base_longo')
    return {
        'id_staging': question_id(meta['escola'], meta['concurso_edicao'], meta['dia'], q.numero),
        'escola': meta['escola'], 'concurso_edicao': meta['concurso_edicao'], 'ano_aplicacao': int(meta['ano_aplicacao']),
        'dia_codigo': meta['dia'], 'materia': materia, 'numero': q.numero,
        'enunciado': '\n'.join(normalize(s) for s in q.stem),
        'texto_base': q.base_text, 'alternativas': alts,
        'gabarito': gabarito, 'gabarito_status': meta.get('gabarito_status', 'definitivo') if gabarito else 'pendente',
        'ano_evidencia': meta.get('ano_evidencia', ''),
        'imagens': figs, 'paginas': [p + 1 for p in q.pages], 'fonte': meta['fonte'], 'arquivo': meta['arquivo'],
        'sha256_arquivo': meta['sha256'], 'qualidade': flags, 'versao': VERSAO,
    }


IMAGE_DIR: str | None = None  # definido no main; None = não recorta figuras (testes)
WORD = re.compile(r'[0-9a-z]+')


def region_words(doc, q: Question, next_start, profile: Profile) -> list[str]:
    """Palavras do caderno na faixa da questão (do número até a próxima questão), sem cabeçalho/rodapé do perfil."""
    words: list[str] = []
    loose = {id(line) for line in q.loose}
    for line in q.lines:
        if id(line) not in loose and not any(p.match(line.text) for p in profile.noise):
            # marcadores de alternativa ("a)", "A ( )", "[A]") não são texto da questão
            words += WORD.findall(fold(profile.alternative.sub(' ', line.text)))
    return words


def coverage(record: dict, source: list[str]) -> float:
    """Fração das palavras do caderno (na faixa da questão) que aparecem no enunciado + alternativas extraídos."""
    if not source:
        return 0.0
    got: dict[str, int] = {}
    for word in WORD.findall(fold(record['enunciado'] + ' ' + ' '.join(record['alternativas'].values()))):
        got[word] = got.get(word, 0) + 1
    hit = 0
    for word in source:
        if got.get(word, 0) > 0:
            got[word] -= 1
            hit += 1
    return round(hit / len(source), 3)


def crop_figures(doc, record: dict) -> None:
    if not IMAGE_DIR:
        return
    for k, fig in enumerate(record['imagens']):
        page = doc[fig['pagina'] - 1]
        clip = fitz.Rect(*fig['bbox']) & page.rect
        if clip.is_empty:
            continue
        path = os.path.join(IMAGE_DIR, f"{record['id_staging']}_p{fig['pagina']}_{k}.png")
        pix = page.get_pixmap(clip=clip, dpi=150)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as handle:
            handle.write(pix.tobytes('png'))
        fig['arquivo'] = os.path.join('imagens', os.path.basename(path))


def emit(doc, questions: list[Question], meta: dict, subject, answers: dict[int, str], profile: Profile) -> list[dict]:
    out = []
    base_subject: dict[str, str] = {}
    for index, q in enumerate(questions):
        if q.base_text:
            # texto-base não atravessa matéria (ex.: texto de Português não vale para Física)
            if base_subject.setdefault(q.base_text, subject(q.numero)) != subject(q.numero):
                q.base_text = ''
        if not q.alts:
            continue  # discursiva: fica só na contagem do relatório
        nxt = questions[index + 1].start if index + 1 < len(questions) else None
        record = to_record(q, meta, subject(q.numero), answers.get(q.numero), figures_for(doc, q, nxt))
        record['cobertura_texto'] = coverage(record, region_words(doc, q, nxt, profile))
        if record['cobertura_texto'] < 0.9:
            record['qualidade'].append('cobertura_baixa')
        crop_figures(doc, record)
        out.append(record)
    return out


def quality(records: list[dict]) -> dict:
    complete = [r for r in records if not {'alternativas_incompletas', 'alternativa_vazia'} & set(r['qualidade'])]
    covs = sorted(r['cobertura_texto'] for r in records) or [0]
    return {'alternativas_completas': len(complete), 'com_gabarito': sum(1 for r in records if r['gabarito']),
            'cobertura_min': covs[0], 'cobertura_mediana': covs[len(covs) // 2],
            'cobertura_baixa': sum(1 for r in records if 'cobertura_baixa' in r['qualidade'])}


# ---------- perfis completos ----------
ITA_SUBJECT = {'fisica': 'Física', 'quimica': 'Química', 'matematica': 'Matemática', 'portugues': 'Português', 'ingles': 'Inglês'}


def extract_ita(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Vestibular ITA (1ª fase): um PDF por matéria e um PDF de gabarito; só questões objetivas (com alternativas)."""
    records, report = [], []
    gabarito_row = next((r for r in rows if r['tipo'].startswith('gabarito')), None)
    grid: dict[str, dict[int, str]] = {}
    if gabarito_row:
        doc = fitz.open(os.path.join(raiz, gabarito_row['arquivo']))
        verify_cover(doc, gabarito_row)
        grid = parse_answer_grid(doc[0].get_text('words'), re.compile(r'Física|Inglês|Português|Matemática|Química'))
    for row in rows:
        if row['tipo'] != 'prova':
            continue
        key = row['dia_codigo'].split('_')[0]
        materia = ITA_SUBJECT[key]
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        lines = [line for i, page in enumerate(doc) for line in page_lines(page, i)]
        questions, discarded = segment(lines, PROFILES['ita'])
        objective = [q for q in questions if q.alts]
        answers = grid.get(materia, {})
        meta = {**row, 'dia': row['dia_codigo']}
        made = emit(doc, questions, meta, lambda n: materia, answers, PROFILES['ita'])
        records += made
        report.append({'arquivo': row['arquivo'], 'materia': materia, 'questoes': len(questions), 'objetivas': len(objective),
                       'discursivas': len(questions) - len(objective), 'gabarito_linhas': len(answers), 'descartes': len(discarded), **quality(made)})
    return records, report


ESPCEX_COUNTS = re.compile(r'(\d+)\s*\([^)]*\)\s*questões\s+de\s+([A-Za-zÀ-ú]+)(?=[\s,;])(?!\s+impressa[^,;]*?na página 1\b)')


def extract_espcex(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Compilado EsPCEx (prova oficial na íntegra + gabarito definitivo nas últimas páginas). Dia = modelo do cabeçalho."""
    records, report = [], []
    for row in rows:
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        days: dict[str, list[int]] = {}
        gab_pages = []
        for i, page in enumerate(doc):
            text = normalize(page.get_text())
            if re.search(r'Gabarito\s+Definitivo', text) or re.search(r'Dia de Prova\s+Gabarito\b', text):
                gab_pages.append(i)
                continue
            model = re.search(r'Provas de [^\n]*? – Modelo ([A-Z])\b', text)
            if model:
                days.setdefault(model.group(1), []).append(i)
        grids: dict[str, dict[int, str]] = {}
        for i in gab_pages:
            words = [(w[0], w[1], w[2], w[3], w[4]) for w in doc[i].get_text('words')]
            # Cabeçalhos "Modelo X": junta a palavra Modelo com a letra seguinte.
            heads = []
            for w in words:
                if w[4] == 'Modelo':
                    letter = min((v for v in words if abs(v[1] - w[1]) < 2 and v[0] > w[0] and re.fullmatch(r'[A-Z]', v[4])), key=lambda v: v[0], default=None)
                    if letter:
                        heads.append((w[0], w[1], w[2], w[3], f'Modelo{letter[4]}'))
            usable = [w for w in words if w[4] != 'Modelo' and not (re.fullmatch(r'[A-Z]', w[4]) and any(abs(w[1] - h[1]) < 2 for h in heads))]
            for name, answers in parse_answer_grid(usable + heads, re.compile(r'Modelo[A-Z]')).items():
                grids.setdefault(name[-1], {}).update(answers)
        for model, pages in sorted(days.items()):
            # instruções com "N (n) questões de Matéria": na 1ª página do modelo ou na anterior (capa interna sem cabeçalho)
            intro = normalize(' '.join(doc[p].get_text() for p in range(max(0, pages[0] - 1), pages[0] + 1)))
            plan = [(int(n), materia) for n, materia in ESPCEX_COUNTS.findall(intro)]
            subject_of = {}
            n = 0
            for count, materia in plan:
                for k in range(count):
                    subject_of[n + k + 1] = materia
                n += count
            # A página de instruções (capa interna) não é texto-base de questão.
            body = [p for p in pages if not re.search(r'Confira a Prova|Instruções para Realização', doc[p].get_text())]
            lines = [line for p in body for line in page_lines(doc[p], p)]
            questions, discarded = segment(lines, PROFILES['espcex'])
            dia = f'Modelo {model}'
            # Só vale como definitivo se a página disser "Gabarito Definitivo"; sem o rótulo, o valor fica com status próprio
            definitive = all(re.search(r'Gabarito\s+Definitivo', normalize(doc[i].get_text())) for i in gab_pages) if gab_pages else False
            meta = {**row, 'dia': dia, 'gabarito_status': 'definitivo' if definitive else 'oficial_sem_rotulo_definitivo'}
            answers = grids.get(model, {})
            made = emit(doc, questions, meta, lambda num: subject_of.get(num, ''), answers, PROFILES['espcex'])
            records += made
            report.append({'arquivo': row['arquivo'], 'materia': dia, 'questoes': len(questions), 'objetivas': len([q for q in questions if q.alts]),
                           'discursivas': 0, 'gabarito_linhas': len(answers), 'previstas_capa': n, 'descartes': len(discarded), **quality(made)})
    return records, report


class CoverYearError(ValueError):
    pass


def verify_cover(doc, row: dict) -> None:
    """Confere o ano da capa: compilado de terceiro → ano de aplicação na capa; ITA → título (vestibular) = aplicação + 1."""
    cover = normalize(' '.join(doc[i].get_text() for i in range(min(2, len(doc)))))
    applied = int(row['ano_aplicacao'])
    if row['escola'] == 'ita':
        expected = applied + 1
        if not re.search(rf'VESTIBULAR\s+{expected}\b', cover, re.I):
            raise CoverYearError(f"{row['arquivo']}: capa sem 'Vestibular {expected}' (aplicação {applied}, convenção N-1)")
        return
    if row.get('ano_evidencia'):
        # ano corrigido com evidência documental (a capa da EEAR traz só o ano do curso, ex.: "CFS 1/2023")
        if not re.search(re.escape(row['concurso_edicao'].split(',')[0]), cover):
            raise CoverYearError(f"{row['arquivo']}: capa não cita {row['concurso_edicao']}")
        return
    if not re.search(rf'\b{applied}\b', cover):
        raise CoverYearError(f"{row['arquivo']}: ano de aplicação {applied} não aparece na capa")


def extract_ita_fase1(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """ITA 2026+ (Vestibular 2026/2027): 1ª fase num PDF só, texto em curvas (sem camada de texto) → OCR local do macOS.
    Matéria pela coluna do gabarito (cabeçalho Matemática/Física/Química/Inglês/Português com os números da questão).
    Tudo que vem de OCR vai para revisão humana (flag `ocr`)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ocr_local
    records, report = [], []
    gab = next((r for r in rows if r['tipo'].startswith('gabarito') and not r['dia_codigo'].endswith('_2f')), None)
    prova = next(r for r in rows if r['tipo'] == 'prova' and r['dia_codigo'].endswith('_fase1'))
    grid: dict[str, dict[int, str]] = {}
    if gab:
        gdoc = fitz.open(os.path.join(raiz, gab['arquivo']))
        verify_cover(gdoc, gab)
        grid = parse_answer_grid(gdoc[0].get_text('words'), re.compile(r'Física|Inglês|Português|Matemática|Química'))
    subject_of = {n: name for name, answers in grid.items() for n in answers}
    answers = {n: letter for col in grid.values() for n, letter in col.items()}
    doc = fitz.open(os.path.join(raiz, prova['arquivo']))
    lines = [line for i, page in enumerate(doc) for line in merge_row_fragments(ocr_page_lines_cached(ocr_local, doc, i))]
    questions, discarded = segment(lines, PROFILES['ita_ocr'])
    meta = {**prova, 'dia': prova['dia_codigo']}
    made = emit(doc, questions, meta, lambda n: subject_of.get(n, ''), answers, PROFILES['ita_ocr'])
    for record in made:
        record['qualidade'].append('ocr')
    records += made
    report.append({'arquivo': prova['arquivo'], 'materia': 'fase1 (OCR)', 'questoes': len(questions), 'objetivas': len(made),
                   'discursivas': len(questions) - len(made), 'gabarito_linhas': len(answers), 'descartes': len(discarded), **quality(made)})
    return records, report


def ocr_page_lines_cached(ocr_local, doc, index: int):
    return ocr_local.ocr_page_lines(doc[index], index, Line, normalize)


def column_order(lines: list[Line], width: float) -> list[Line]:
    """Página em duas colunas: coluna da esquerda inteira, depois a da direita (linha larga conta na esquerda)."""
    mid = width / 2
    return sorted(lines, key=lambda line: (line.page, 0 if line.x0 < mid - 20 else 1, round(line.y0 / 3), line.x0))


def eear_answer_grid(page) -> dict[int, tuple[str, str]]:
    """Gabarito oficial impresso no caderno da EEAR: cabeçalho com as matérias (uma por coluna) e pares número–letra."""
    words = page.get_text('words')
    title = next((w for w in words if w[4] in ('OFICIAL', 'PROVISÓRIO')), None)
    if not title:
        return {}
    cells = [w for w in words if re.fullmatch(r'[A-E]|Anulada|ANULADA|\*', w[4])]
    # número de questão = número com uma letra (ou "Anulada") logo à direita na mesma linha; exclui o "CÓDIGO 81" do título
    nums = [w for w in words if w[1] > title[1] + 3 and re.fullmatch(r'\d{1,3}', w[4])
            and any(c[0] > w[0] and c[0] - w[0] < 80 and abs(c[1] - w[1]) <= 4 for c in cells)]
    if not nums:
        return {}
    first_row = min(w[1] for w in nums)
    head_words = sorted([w for w in words if title[1] + 3 < w[1] < first_row - 2 and re.fullmatch(r'[A-Za-zÀ-ú.()]+', w[4])], key=lambda w: (round(w[1] / 3), w[0]))
    heads: list[list] = []
    for w in head_words:  # junta palavras vizinhas do mesmo cabeçalho
        if heads and abs(heads[-1][1] - w[1]) < 3 and w[0] - heads[-1][2] < 8:
            heads[-1][2] = w[2]
            heads[-1][4] += ' ' + w[4]
        else:
            heads.append([w[0], w[1], w[2], w[3], w[4]])
    heads.sort(key=lambda h: h[0])
    lets = [w for w in words if w[1] >= first_row - 4 and re.fullmatch(r'[A-E]|Anulada|ANULADA|\*', w[4])]
    out: dict[int, tuple[str, str]] = {}
    for num in nums:
        nxt = [c for c in lets if c[0] > num[0] and abs(c[1] - num[1]) <= 4]
        if not nxt:
            continue
        letter = min(nxt, key=lambda c: c[0])[4]
        owner = [h for h in heads if h[0] - 30 <= num[0]]
        subject = owner[-1][4] if owner else ''
        out[int(num[4])] = (letter if re.fullmatch(r'[A-E]', letter) else 'anulada', subject)
    return out


EEAR_SUBJECT = {'Português': 'Língua Portuguesa', 'Inglês': 'Língua Inglesa'}


def extract_eear(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Cadernos oficiais da EEAR (CFS e EAGS): capa com "CÓDIGO DA PROVA", gabarito oficial na 2ª página, questões em duas
    colunas, alternativas a)–d). Um PDF pode ter vários cadernos (EAGS: um por especialidade e versão)."""
    records, report = [], []
    for row in rows:
        if row['tipo'] != 'prova':
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        covers = [i for i, page in enumerate(doc) if 'EXAME DE ADMISSÃO' in page.get_text()] or [0]
        for k, start in enumerate(covers):
            end = covers[k + 1] if k + 1 < len(covers) else len(doc)
            cover = normalize(' '.join(doc[start].get_text().split()))
            code = re.search(r'CÓDIGO DA\s*PROVA\s*(\d+)', cover)
            modality = re.search(r'(?:CFS \d/\d{4}|EAGS \d{4})\s+(.*?)\s+Gabarito Oficial', cover)
            provas_de = re.search(r'PROVAS DE:\s*(.*?)\s+CÓDIGO', cover)
            grid_pages = [i for i in range(start, end) if re.search(r'GABARITO (OFICIAL|PROVISÓRIO)', doc[i].get_text())]
            provisional = any('GABARITO PROVISÓRIO' in doc[i].get_text() for i in grid_pages)
            grid: dict[int, tuple[str, str]] = {}
            for i in grid_pages:
                grid.update(eear_answer_grid(doc[i]))
            spec = re.search(r'CÓDIGO \d+ - ([A-Z]{2,4})', normalize(' '.join(doc[grid_pages[0]].get_text().split()))) if grid_pages else None
            body = [i for i in range(start + 1, end) if i not in grid_pages]
            lines = column_order([line for i in body for line in page_lines(doc[i], i)], doc[start].rect.width)
            questions, discarded = segment(lines, PROFILES['eear'])
            dia = f"código {code.group(1) if code else '?'}"
            modalidade = (modality.group(1).strip('* ').strip() if modality else '') or (provas_de.group(1) if provas_de else '')
            # Gabarito oficial impresso no caderno (divulgado depois dos recursos, IE: "gabaritos oficiais e pareceres das FIFQ")
            # = definitivo. Gabarito provisório não vale como oficial: vai para gabarito_provisorio e a questão fica pendente.
            meta = {**row, 'dia': dia, 'letras': 'ABCD', 'gabarito_status': 'definitivo (oficial no caderno)'}
            official = {} if provisional else {n: v[0] for n, v in grid.items()}
            made = emit(doc, questions, meta, lambda n: EEAR_SUBJECT.get(grid.get(n, ('', ''))[1], grid.get(n, ('', ''))[1]), official, PROFILES['eear'])
            for record in made:
                if provisional:
                    record['gabarito_provisorio'] = grid.get(record['numero'], (None, ''))[0]
                    record['qualidade'] = [f for f in record['qualidade'] if f != 'gabarito_ausente'] + ['gabarito_pendente']
                record['modalidade'] = modalidade
                record['especialidade_sigla'] = spec.group(1) if spec else ''
            records += made
            report.append({'arquivo': row['arquivo'], 'materia': f'{dia} {modalidade}'[:80], 'questoes': len(questions), 'objetivas': len(made),
                           'discursivas': 0, 'gabarito_linhas': len(grid), 'descartes': len(discarded), **quality(made)})
    return records, report


EXTRACTORS = {'eear': extract_eear, 'ita': extract_ita, 'espcex': extract_espcex, 'ita_fase1': extract_ita_fase1}


def collapse_versions(records: list[dict]) -> dict[str, int]:
    """Cadernos com vários códigos da mesma prova (EEAR: mesmas questões em outra ordem). Fica um código canônico por
    edição e modalidade (mais questões, alternativas completas e gabarito definitivo); os outros ficam marcados como
    `versao_caderno: outro_codigo` e não contam como questões novas."""
    groups: dict[tuple, dict[str, list[dict]]] = {}
    for record in records:
        if record.get('modalidade'):
            groups.setdefault((record['concurso_edicao'], record['modalidade']), {}).setdefault(record['dia_codigo'], []).append(record)
    collapsed = 0
    for codes in groups.values():
        def score(item):
            code, recs = item
            return (len(recs), sum(1 for r in recs if 'alternativas_incompletas' not in r['qualidade']),
                    sum(1 for r in recs if r['gabarito_status'].startswith('definitivo')), -int(re.sub(r'\D', '', code) or 0))
        canonical = max(codes.items(), key=score)[0]
        for code, recs in codes.items():
            for record in recs:
                record['versao_caderno'] = 'canonico' if code == canonical else 'outro_codigo'
                record['codigo_canonico'] = canonical
                collapsed += code != canonical
    return {'versoes_descartadas': collapsed}


def write_private(path: str, text: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(text)
    os.chmod(path, 0o600)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--raiz', required=True)
    parser.add_argument('--saida', required=True)
    parser.add_argument('--grupo', action='append', required=True, help='perfil:concurso_edicao (ex.: ita:Vestibular ITA 2015)')
    parser.add_argument('--itens', help='itens.jsonl do banco atual (deduplicação)')
    parser.add_argument('--ano-aplicacao', action='append', default=[],
                        help='correção do ano do inventário com evidência: "CFS 1/2023=2022=IE oficial: gabaritos em 28/06/2022"')
    parser.add_argument('--qc-dir', help='pasta com qc_*_b*.json (deduplicação contra o QConcursos)')
    args = parser.parse_args(argv)
    with open(os.path.join(args.raiz, 'inventario.csv'), encoding='utf-8-sig') as handle:
        inventory = list(csv.DictReader(handle, delimiter=';'))
    global IMAGE_DIR
    IMAGE_DIR = os.path.join(args.saida, 'imagens')
    os.makedirs(IMAGE_DIR, mode=0o700, exist_ok=True)
    fixes = {}
    for item in args.ano_aplicacao:
        edition, year, evidence = item.split('=', 2)
        fixes[edition] = (year, evidence)
    records, report = [], []
    for group in args.grupo:
        profile, edition = group.split(':', 1)
        rows = [r for r in inventory if r['concurso_edicao'] == edition]
        if edition in fixes:
            year, evidence = fixes[edition]
            rows = [{**r, 'ano_aplicacao': year, 'ano_evidencia': f"inventário dizia {r['ano_aplicacao']}; {evidence}"} for r in rows]
        if not rows:
            raise SystemExit(f'Grupo sem arquivos no inventário: {group}')
        for r in rows:
            with open(os.path.join(args.raiz, r['arquivo']), 'rb') as handle:
                digest = hashlib.sha256(handle.read()).hexdigest()
            if digest != r['sha256']:
                raise SystemExit(f"sha256 divergente: {r['arquivo']}")
        recs, rep = EXTRACTORS[profile](args.raiz, rows)
        records += recs
        report += [{'grupo': group, **item} for item in rep]
    ids = [r['id_staging'] for r in records]
    if len(ids) != len(set(ids)):
        raise SystemExit('id_staging duplicado')
    report.append(collapse_versions(records))
    dedup = None
    if args.itens:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import dedup_provas
        qc_map = dedup_provas.load_qc_to_bank(os.path.join(args.qc_dir, 'qc_evidencia_todas.csv')) if args.qc_dir else {}
        dedup = dedup_provas.mark(records, dedup_provas.load_bank(args.itens), dedup_provas.load_qc(args.qc_dir) if args.qc_dir else None, qc_map)
        report.append({'deduplicacao': dedup})
    os.makedirs(args.saida, exist_ok=True)
    write_private(os.path.join(args.saida, 'questoes-staging.jsonl'), ''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in records))
    write_private(os.path.join(args.saida, 'relatorio-extracao.json'), json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'questoes': len(records), 'relatorio': report}, ensure_ascii=False, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
