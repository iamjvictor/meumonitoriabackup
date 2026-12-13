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

VERSAO = 'E4-3'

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
    # Escola Naval (CPAEN 2022+): caderno escaneado (OCR), duas colunas, "QUESTÃO N", alternativas "(A)" (OCR lê "(D}")
    'en_ocr': Profile('en_ocr', re.compile(r'^QUEST[ÃA]O\s*(\d{1,2})\b\.?\s*(.*)$'),
                      re.compile(r'^\W{0,2}\(\s*([A-EАВСЕ])\s*[)}\]]'),  # só no começo da linha: "(A)" no meio do texto é rótulo
                      [re.compile(r'^Prova:? ?\w+$'), re.compile(r'^CPAEN ?/ ?\d{4}$'), re.compile(r'^P[áa]gina:? ?\d+ ?/ ?\d+$'),
                       re.compile(r'^\W*\d\s*[°º]?\s*D[Ii][Aa]\b.*PROVA DE', re.I), re.compile(r'^PROVA (AZUL|AMARELA|VERDE|ROSA)$', re.I)]),
    # IME (compilado de terceiro com a prova oficial): "5ª QUESTÃO" + "Valor: 0,25"; 1ª fase escaneada (OCR), 2ª fase em texto
    'ime': Profile('ime', re.compile(r'^(\d{1,2})\s*[ªº°a]?\s*QUEST\s?[ÃA]O\b\s*(.*)$'), re.compile(r'(?:(?<=\s)|^)\(([A-E])\)'),
                   [re.compile(r'^Valor: ?\d'), re.compile(r'^RASCUNHO$')], page_number_margin=60),
    'ime_ocr': Profile('ime_ocr', re.compile(r'^(\d{1,2})\s*[ªº°a]?\s*QUEST\s?[ÃA]O\b\s*(.*)$'),
                       re.compile(r'(?:(?<=\s)|^)\(\s*([A-Ea-eАВСЕ])\s*[)}\]]'), [re.compile(r'^Valor: ?\d'), re.compile(r'^RASCUNHO$')],
                       page_number_margin=60),
    # EFOMM (compilado de terceiro, cadernos oficiais escaneados): "1ª Questão", "(A)", duas colunas
    'efomm_ocr': Profile('efomm_ocr', re.compile(r'^(\d{1,3})\s*[ªaº°*•]?\s*Quest[ãa]o\b\.?\s*(.*)$', re.I),
                         re.compile(r'^\W{0,2}\(\s*([A-EАВСЕ])\s*[)}\]]'),
                         [re.compile(r'^Prova:? ?\w+$'), re.compile(r'^\d{1,2} ?/ ?\d{1,2}$'), re.compile(r'^PS-? ?EFOMM', re.I),
                          re.compile(r'^(INGL\w+|MATEM\w+) e (PORTUGU\w+|F\w+)$', re.I), re.compile(r'^Processo Seletivo EFOMM', re.I)]),
    # ESA 2010–2016 (documento oficial "Solução das questões"): sem número; alternativas "A)" / "a)" / "E )"
    'esa': Profile('esa', re.compile(r'^$^'), re.compile(r'(?:(?<=\s)|^)([A-Ea-e])\s?\)'), []),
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
    if profile.name.endswith('_ocr') and expected is not None and numero != expected and match.group(1)[:-1] == str(expected):
        numero = expected  # OCR leu o "ª" como dígito ("4ª" → "42")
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


LABEL_GAP = 14.0  # pt: rótulo (eixo, vértice, legenda curta) encostado na figura
LABEL_REACH = 36.0  # pt: o recorte cresce no máximo isso para cada lado
LABEL_MAX = 8  # caracteres de um rótulo; palavra maior é texto corrido, fica fora


def grow_labels(page, box: tuple[float, float, float, float], top: float, bottom: float) -> tuple[float, float, float, float]:
    """Rótulos da figura são texto, não desenho: o recorte cresce até cobrir as palavras curtas encostadas nela (e os
    traços vizinhos), sem sair da faixa da questão. Corrige recorte cortado (conferência EsPCEx 2022 / EPCAR)."""
    x0, y0, x1, y1 = box
    items = [w[:4] for w in page.get_text('words') if len(w[4]) <= LABEL_MAX]
    items += [tuple(d['rect']) for d in page.get_drawings() if d['rect'].width * d['rect'].height < 0.3 * page.rect.width * page.rect.height]
    # só perto da figura original: palavras curtas do enunciado encadeadas não puxam o recorte para o texto todo
    items = [r for r in items if r[1] >= top - 2 and r[3] <= bottom + 2 and r[0] >= box[0] - LABEL_REACH and r[2] <= box[2] + LABEL_REACH
             and r[1] >= box[1] - LABEL_REACH and r[3] <= box[3] + LABEL_REACH]
    for _ in range(6):
        grown = False
        for a0, b0, a1, b1 in items:
            near = a0 <= x1 + LABEL_GAP and a1 >= x0 - LABEL_GAP and b0 <= y1 + LABEL_GAP and b1 >= y0 - LABEL_GAP
            inside = a0 >= x0 and b0 >= y0 and a1 <= x1 and b1 <= y1
            if near and not inside:
                x0, y0, x1, y1 = min(x0, a0), min(y0, b0), max(x1, a1), max(y1, b1)
                grown = True
        if not grown:
            break
    return x0, y0, x1, y1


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
            x0, y0, x1, y1 = grow_labels(page, (x0, y0, x1, y1), top, bottom)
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
    # a mesma imagem reaproveitada várias vezes na página (ou rótulos que levam ao mesmo recorte) = um recorte só
    seen: set[tuple] = set()
    return [fig for fig in figs if (key := (fig['pagina'], tuple(fig['bbox']))) not in seen and not seen.add(key)]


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


def emit(doc, questions: list[Question], meta: dict, subject, answers: dict[int, str], profile: Profile,
         all_objective: bool = False) -> list[dict]:
    """`all_objective`: prova só de objetivas (EN) → questão sem alternativa lida (OCR) entra com a flag, não some."""
    out = []
    base_subject: dict[str, str] = {}
    for index, q in enumerate(questions):
        if q.base_text:
            # texto-base não atravessa matéria (ex.: texto de Português não vale para Física)
            if base_subject.setdefault(q.base_text, subject(q.numero)) != subject(q.numero):
                q.base_text = ''
        if not q.alts and not all_objective:
            continue  # discursiva: fica só na contagem do relatório
        nxt = questions[index + 1].start if index + 1 < len(questions) else None
        record = to_record(q, meta, subject(q.numero), answers.get(q.numero), figures_for(doc, q, nxt))
        if not record['materia']:
            record['qualidade'].append('materia_ausente')  # matéria não lida do gabarito/estrutura: revisor define
        if any(len(text) > ALT_MAX for text in record['alternativas'].values()):
            record['qualidade'].append('alternativa_longa')  # texto-base/coluna vizinha colado na alternativa (conferência E4)
        if meta.get('escola') == 'eear' and not meta.get('ano_evidencia'):
            record['qualidade'].append('ano_a_conferir')  # capa da EEAR só traz o curso (ex.: CFS 2/2023), não a data da prova
        if record['imagens'] and q.lines:  # figura: recorte da questão inteira também (alternativa em gráfico, legenda longe)
            record['imagens'] += question_crops(doc, q, doc[q.start[0]].rect.width, questions[index + 1] if index + 1 < len(questions) else None)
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


def verify_cover(doc, row: dict, cover: str | None = None) -> None:
    """Confere o ano da capa: compilado de terceiro → ano de aplicação na capa; ITA → título (vestibular) = aplicação + 1.
    `cover` permite passar o texto da capa lido por OCR (PDF escaneado)."""
    if cover is None:
        cover = normalize(' '.join(doc[i].get_text() for i in range(min(2, len(doc)))))
    cover = ' '.join(cover.split())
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


def edital_structure(raiz: str, escola: str, edicao: str) -> tuple[dict[str, list[tuple[str, int]]], str]:
    """Matérias e número de objetivas por dia, de estrutura-provas-edital.csv (ao lado de provas-antigas/). Sem a edição,
    usa a edição mais recente anterior da mesma escola e devolve a nota de onde veio."""
    path = os.path.join(raiz, '..', 'estrutura-provas-edital.csv')
    if not os.path.exists(path):
        return {}, 'estrutura-provas-edital.csv ausente'
    with open(path, encoding='utf-8-sig') as handle:
        rows = [r for r in csv.DictReader(handle, delimiter=';') if r['escola'] == escola]
    year = int(re.search(r'\d{4}', edicao).group(0))
    editions = sorted({r['edicao'] for r in rows if re.search(r'\d{4}', r['edicao'])}, key=lambda e: int(re.search(r'\d{4}', e).group(0)))
    chosen = edicao if edicao in editions else next((e for e in reversed(editions) if int(re.search(r'\d{4}', e).group(0)) < year), None)
    if not chosen:
        return {}, f'sem estrutura de edital para {escola}'
    out: dict[str, list[tuple[str, int]]] = {}
    for r in rows:
        if r['edicao'] == chosen and int(r['n_objetivas'] or 0):
            out.setdefault(r['dia_fase'], []).append((r['materia'], int(r['n_objetivas'])))
    note = f'estrutura do edital {chosen}' + ('' if chosen == edicao else f' ({edicao} sem estrutura no catálogo: conferir)')
    return out, note


OCR_MARKER = re.compile(r'^\W{0,2}\(\s*[A-EАВСЕ]\s*[)}\]]')


def ocr_columns(ocr_local, doc, index: int, mid: float) -> list[Line]:
    """Página escaneada em duas colunas: OCR de cada coluna separada (o Vision junta linhas vizinhas das duas colunas).
    Página de largura inteira (texto-base corrido) fica com o OCR da página toda."""
    page = doc[index]
    full = ocr_page_lines_cached(ocr_local, doc, index)
    crossing = [l for l in full if l.x0 < mid - 15 and l.x1 > mid + 15]
    if full and len(crossing) > 0.5 * len(full):
        return merge_row_fragments(full)
    w, h = page.rect.width, page.rect.height
    lines = ocr_page_lines_cached(ocr_local, doc, index, (0, 0, mid, h)) + ocr_page_lines_cached(ocr_local, doc, index, (mid, 0, w, h))
    # O OCR da coluna às vezes perde o marcador "(C)" que o OCR da página inteira lê (marcador separado do texto da
    # alternativa): completa só o marcador, na posição lida na página inteira, se a coluna não tem marcador ali.
    for line in full:
        m = OCR_MARKER.match(line.text)
        if not m:
            continue
        if any(OCR_MARKER.match(c.text) and abs(c.y0 - line.y0) <= 6 and abs(c.x0 - line.x0) <= 12 for c in lines):
            continue
        x1 = line.x1 if len(line.text) <= m.end() + 1 else line.x0 + 15
        lines.append(Line(index, line.x0, line.y0, x1, line.y1, m.group(0).strip(), line.fonts, ((m.group(0).strip(), (line.x0,)),)))
    lines.sort(key=lambda line: (round(line.y0 / 3), line.x0))
    return column_order(merge_row_fragments(lines, mid), 2 * mid)


ALT_MAX = 300  # caracteres; acima disso a alternativa quase sempre trouxe texto de fora
CROP_MARGIN = 40.0  # rodapé/cabeçalho da página fora do recorte


def following(questions: list[Question], q: Question) -> Question | None:
    index = next(i for i, item in enumerate(questions) if item is q)
    return questions[index + 1] if index + 1 < len(questions) else None


def question_crops(doc, q: Question, mid: float, nxt: Question | None = None, block_end: bool = False) -> list[dict]:
    """Recorte da faixa da questão em cada página/coluna (PDF escaneado: figura e fórmula só no recorte, para o revisor).
    Alternativa em gráfico/fórmula não vira linha de OCR: o último bloco vai até o início da próxima questão (ou o fim da
    coluna), e a sobra antes da próxima questão numa página/coluna seguinte também entra."""
    boxes: dict[tuple[int, int], list[float]] = {}

    def col_of(lines: list[Line], page: int) -> int:
        first = next((l for l in lines if l.page == page), None)
        return 0 if not first or first.x0 < mid - 15 else 1

    def add(page: int, col: int, y0: float, y1: float) -> None:
        box = boxes.setdefault((page, col), [y0, y1])
        box[0] = min(box[0], y0); box[1] = max(box[1], y1)
    add(q.start[0], col_of(q.lines, q.start[0]), q.start[1], q.start[1] + 10)  # linha "QUESTÃO N"
    for line in q.lines:
        add(line.page, 0 if line.x0 < mid - 15 else 1, line.y0, line.y1)
    if block_end and nxt is not None and nxt.start[0] > q.start[0]:
        # última questão da matéria (ex.: EN Mat 22 → Inglês): linhas da página seguinte são o texto-base da próxima
        # matéria, não sobra da questão. O recorte fica na página da questão e vai até o fim dela (coluna da direita
        # inteira também: alternativa em desenho não vira linha de OCR)
        boxes = {key: box for key, box in boxes.items() if key[0] == q.start[0]}
        page = q.start[0]
        if (page, 0) in boxes and mid < doc[page].rect.width:
            boxes[(page, 1)] = [CROP_MARGIN, doc[page].rect.height - CROP_MARGIN]
        nxt = None
    last = max(boxes)
    for key, box in boxes.items():  # a questão continua depois deste bloco: ele vai até o fim da coluna
        if key != last:
            box[1] = max(box[1], doc[key[0]].rect.height - CROP_MARGIN)
    nxt_at = (nxt.start[0], col_of(nxt.lines, nxt.start[0])) if nxt else None
    if nxt_at == last:
        boxes[last][1] = max(boxes[last][1], nxt.start[1] - 2)
    else:
        boxes[last][1] = max(boxes[last][1], doc[last[0]].rect.height - CROP_MARGIN)
        if nxt_at and nxt_at > last and nxt.start[1] - CROP_MARGIN > 20:  # continua na coluna/página seguinte antes da próxima
            following_slot = (last[0], 1) if last[1] == 0 and mid < doc[last[0]].rect.width else (last[0] + 1, 0)
            if following_slot == nxt_at:
                add(nxt_at[0], nxt_at[1], CROP_MARGIN, nxt.start[1] - 2)
    out = []
    for (page_index, col), (y0, y1) in sorted(boxes.items()):
        width = doc[page_index].rect.width
        x0, x1 = (0, min(width, mid + FIG_PAD)) if col == 0 else (max(0, mid - FIG_PAD), width)  # sobra contra corte lateral
        out.append({'pagina': page_index + 1, 'tipo': 'recorte_questao', 'bbox': [round(x0, 1), round(max(0, y0 - FIG_PAD), 1), round(x1, 1), round(y1 + FIG_PAD, 1)]})
    return out


EN_DAY_ORDER = {'1º dia': ('Matemática', 'Inglês'), '2º dia': ('Física', 'Português')}


def extract_en(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Escola Naval (CPAEN): cadernos oficiais escaneados (OCR local), um PDF por dia e cor; as cores são versões do mesmo
    caderno (fica uma canônica por dia). 40 objetivas por dia; matéria pela estrutura do edital (22 + 18). Sem gabarito
    definitivo no acervo → `gabarito_pendente`. Tudo vai para revisão humana (flag `ocr`)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ocr_local
    records, report = [], []
    profile = PROFILES['en_ocr']
    structure, note = edital_structure(raiz, 'Escola Naval', rows[0]['concurso_edicao'])
    for row in rows:
        if row['tipo'] != 'prova':
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        mid = doc[0].rect.width / 2
        cover = ' '.join(l.text for l in ocr_page_lines_cached(ocr_local, doc, 0))
        verify_cover(doc, row, cover)
        name = fold(os.path.basename(row['arquivo']))
        day_match = re.search(r'(?:^|[^0-9])(\d)\s*[°º]?\s*dia', fold(cover)) or re.search(r'(?:d|dia_?)([12])(?:_|\b)', name)
        day = '2º dia' if (day_match and day_match.group(1) == '2') or 'fisica' in name else '1º dia'
        color = next((c for c in ('azul', 'amarela', 'verde', 'rosa') if c in fold(cover) or c in name or c[:3] in name.split('_')[-1]), '?')
        page_q = {}
        for i in range(1, len(doc)):
            full = ocr_page_lines_cached(ocr_local, doc, i)
            page_q[i] = any(profile.question.match(l.text) for l in full)
            if any(re.match(r'PROVA DE REDA|RASCUNHO PARA REDA|INSTRU[ÇC][ÕO]ES GERAIS', l.text) for l in full):
                break
        last = max((i for i, has in page_q.items() if has), default=0)
        lines = [line for i in range(1, last + 1) for line in ocr_columns(ocr_local, doc, i, mid)]
        questions, discarded = segment(lines, profile)
        plan = structure.get(day, [])
        order = list(EN_DAY_ORDER[day])
        if day == '2º dia' and questions and questions[0].base_text:
            order.reverse()  # texto de Português antes da questão 1: Português vem primeiro (CPAEN 2026)
        counts = dict(plan)
        subject_of, n = {}, 0
        for materia in order:
            for k in range(counts.get(materia, 0)):
                subject_of[n + k + 1] = materia
            n += counts.get(materia, 0)
        meta = {**row, 'dia': f'{day} – {color}', 'gabarito_status': 'pendente'}
        made = emit(doc, questions, meta, lambda num: subject_of.get(num, ''), {}, profile, all_objective=True)
        by_num = {q.numero: q for q in questions}
        for record in made:
            record['qualidade'] = [f for f in record['qualidade'] if f != 'gabarito_ausente'] + ['gabarito_pendente', 'ocr']
            record['modalidade'] = day
            record['materia_evidencia'] = f"{' + '.join(f'{m} {counts.get(m, 0)}' for m in order)} ({note})"
            record['imagens'] = [i for i in record['imagens'] if i['tipo'] != 'recorte_questao'] + question_crops(doc, by_num[record['numero']], mid, following(questions, by_num[record['numero']]),
                                                                                                       block_end=subject_of.get(record['numero']) != subject_of.get(record['numero'] + 1))
            crop_figures(doc, record)
        records += made
        report.append({'arquivo': row['arquivo'], 'materia': f'{day} {color} ({" → ".join(order)})', 'questoes': len(questions),
                       'objetivas': len(made), 'discursivas': len(questions) - len(made), 'previstas_capa': n,
                       'gabarito_linhas': 0, 'descartes': len(discarded), **quality(made)})
    return records, report


def grid_reorder(lines: list[Line], profile: Profile) -> list[Line]:
    """Questões lado a lado (cloze do Inglês do IME: "21ª QUESTÃO  22ª QUESTÃO ..." na mesma linha, alternativas em colunas):
    cada linha abaixo vai para o cabeçalho da sua coluna, e a ordem vira questão a questão."""
    out: list[Line] = []
    i = 0
    while i < len(lines):
        row = [l for l in lines[i:i + 8] if l.page == lines[i].page and abs(l.y0 - lines[i].y0) <= 4 and profile.question.match(l.text)]
        if len(row) < 2 or not profile.question.match(lines[i].text):
            out.append(lines[i])
            i += 1
            continue
        heads = sorted(row, key=lambda l: l.x0)
        j = i + sum(1 for l in lines[i:i + 8] if l.page == lines[i].page and abs(l.y0 - lines[i].y0) <= 4)
        body = []
        while j < len(lines) and lines[j].page == heads[0].page and not profile.question.match(lines[j].text):
            body.append(lines[j])
            j += 1
        for k, head in enumerate(heads):
            out.append(head)
            out += [l for l in body if max((h for h in heads if h.x0 <= l.x0 + 5), key=lambda h: h.x0, default=heads[0]) is head]
        i = j
    return out


IME_SUBJECTS = {'objetiva': [('Matemática', 15), ('Física', 15), ('Química', 10)], 'linguas': [('Português', 20), ('Inglês', 20)]}


def pair_answers(words: list) -> dict[int, str]:
    """Número de questão (1–2 dígitos) com a letra logo à direita na mesma linha (tolerância 4 pt) → {número: letra|'anulada'}."""
    cells = [w for w in words if re.fullmatch(r'[A-E]|ANULADA|Anulada|anulada|\*', w[4])]
    out: dict[int, str] = {}
    for w in words:
        if not re.fullmatch(r'\d{1,2}', w[4]):
            continue
        right = [c for c in cells if 0 < c[0] - w[2] < 90 and abs(c[1] - w[1]) <= 4]
        if right:
            letter = min(right, key=lambda c: c[0])[4]
            out[int(w[4])] = letter if re.fullmatch(r'[A-E]', letter) else 'anulada'
    return out


def extract_ime(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Compilado IME (terceiro, prova oficial na íntegra): 1ª fase objetiva (40: Matemática 15, Física 15, Química 10 — blocos
    do gabarito oficial), discursivas (só contadas) e Português/Inglês (20 + 20) da 2ª fase. Páginas sem texto → OCR local.
    Gabarito com rótulo DEFINITIVO/FINAL = definitivo; sem rótulo → conferir."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ocr_local
    records, report = [], []
    for row in rows:
        if not row['tipo'].startswith('prova'):
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        grids: dict[str, tuple[dict[int, str], str]] = {}
        pages: list[tuple[int, list[Line], bool, str]] = []
        for i in range(1, len(doc)):
            text = normalize(doc[i].get_text())
            # IME 2021: tabela de línguas sem cabeçalho "Questão" ("Gabarito Português / Gabarito Inglês")
            if (re.search(r'GABARITO', text, re.I) and re.search(r'Quest[ãa]o|Gabarito\s+(Portugu|Ingl)', text, re.I)
                    and re.search(r'\b\d{1,2}\s+[A-E]\b', ' '.join(text.split()))):
                kind = 'linguas' if re.search(r'PORTUGU', text, re.I) else 'objetiva'
                status = 'definitivo' if re.search(r'GABARITO (DEFINITIVO|FINAL)', text) else 'oficial_sem_rotulo_definitivo'
                words = doc[i].get_text('words')
                if doc[i].rotation:  # página de gabarito girada (paisagem): volta para a orientação de leitura
                    m = doc[i].rotation_matrix
                    words = [(*(fitz.Point(w[0], w[1]) * m), *(fitz.Point(w[2], w[3]) * m), w[4]) for w in words]
                    words = [(min(w[0], w[2]), min(w[1], w[3]), max(w[0], w[2]), max(w[1], w[3]), w[4]) for w in words]
                grids[kind] = (pair_answers(words), status)
                continue
            if 'Como tirar proveito' in text or re.fullmatch(r'\s*RASCUNHO\s*\d*\s*', text):
                continue
            scanned = not text.strip()
            lines = merge_row_fragments(ocr_page_lines_cached(ocr_local, doc, i)) if scanned else page_lines(doc[i], i)
            pages.append((i, lines, scanned, text))
        # cadernos: recomeça a cada "1ª QUESTÃO"
        cadernos: list[list[tuple[int, list[Line], bool, str]]] = []
        for page in pages:
            starts_one = any((m := PROFILES['ime_ocr'].question.match(l.text)) and int(m.group(1)) == 1 for l in page[1])
            if starts_one or not cadernos:
                cadernos.append([])
            cadernos[-1].append(page)
        seen_objective = False
        for caderno in cadernos:
            scanned = sum(p[2] for p in caderno) * 2 > len(caderno)  # página de imagem solta no meio não faz o caderno todo ser OCR
            profile = PROFILES['ime_ocr' if scanned else 'ime']
            questions, discarded = segment([l for p in caderno for l in grid_reorder(p[1], profile)], profile)
            objective = [q for q in questions if len(q.alts) >= 3]
            # 1º caderno com objetivas = 1ª fase; depois dela, caderno com objetivas = Português/Inglês (a capa da 2ª fase
            # fica antes da página da "1ª QUESTÃO"); discursivas não têm alternativas (A)–(E)
            if not seen_objective and len(objective) >= 20:
                kind, seen_objective = 'objetiva', True
            elif seen_objective and len(objective) >= 10:
                kind = 'linguas'
            else:
                report.append({'arquivo': row['arquivo'], 'materia': f'caderno discursivo (pág. {caderno[0][0] + 1})', 'questoes': len(questions),
                               'objetivas': 0, 'discursivas': len(questions), 'descartes': len(discarded)})
                continue
            subject_of, n = {}, 0
            for materia, count in IME_SUBJECTS[kind]:
                for k in range(count):
                    subject_of[n + k + 1] = materia
                n += count
            answers, status = grids.get(kind, ({}, 'pendente'))
            dia = 'Objetiva (1ª fase)' if kind == 'objetiva' else 'Português e Inglês (2ª fase)'
            meta = {**row, 'dia': dia, 'gabarito_status': status}
            made = emit(doc, questions, meta, lambda num: subject_of.get(num, ''), answers, profile, all_objective=kind == 'objetiva')
            for record in made:
                if scanned:
                    record['qualidade'].append('ocr')
                    this = next(item for item in questions if item.numero == record['numero'])
                    record['imagens'] = [i for i in record['imagens'] if i['tipo'] != 'recorte_questao'] + question_crops(doc, this, doc[0].rect.width, following(questions, this))
                    crop_figures(doc, record)
                if not record['gabarito']:
                    record['qualidade'] = [f for f in record['qualidade'] if f != 'gabarito_ausente'] + ['gabarito_pendente']
                record['materia_evidencia'] = 'blocos do gabarito oficial IME: ' + ', '.join(f'{m} {c}' for m, c in IME_SUBJECTS[kind])
            records += made
            report.append({'arquivo': row['arquivo'], 'materia': dia + (' (OCR)' if scanned else ''), 'questoes': len(questions), 'objetivas': len(made),
                           'discursivas': len(questions) - len(objective), 'gabarito_linhas': len(answers), 'gabarito_status': status,
                           'previstas_capa': n, 'descartes': len(discarded), **quality(made)})
    return records, report


def extract_epcar(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Compilado EPCAR/CPCAR (terceiro, caderno oficial na íntegra): "01 - ..." com a) a d), duas colunas; 48 questões na
    ordem da capa (Língua Portuguesa, Matemática, Língua Inglesa; 16 cada); gabarito oficial no fim, versões A/B/C lado a lado
    (vale a versão do caderno)."""
    records, report = [], []
    for row in rows:
        if not row['tipo'].startswith('prova'):
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        texts = [normalize(page.get_text()) for page in doc]
        start = next(i for i, t in enumerate(texts) if 'CADERNO DE QUESTÕES' in t)
        version = re.search(r'VERSÃO DA PROVA:\s*([A-C])', texts[start])
        version = version.group(1) if version else 'A'
        gab = [i for i, t in enumerate(texts) if 'GABARITO OFICIAL' in t and i > start]
        answers: dict[int, str] = {}
        for i in gab:
            words = doc[i].get_text('words')
            heads = sorted([w for w in words if w[4] == 'VERSÃO'], key=lambda w: w[0])
            mine = next((k for k, h in enumerate(heads) if any(v[4] == version and abs(v[1] - h[1]) < 3 and 0 < v[0] - h[2] < 15 for v in words)), 0)
            lo = heads[mine][0] - 20 if heads else 0
            hi = heads[mine + 1][0] - 20 if heads and mine + 1 < len(heads) else 1e9
            answers.update(pair_answers([w for w in words if lo <= w[0] < hi]))
        order = re.search(r'PROVAS DE (.*?)(?:\n|$)', texts[start])
        plan = [('Língua Portuguesa', 16), ('Matemática', 16), ('Língua Inglesa', 16)]
        subject_of, n = {}, 0
        for materia, count in plan:
            for k in range(count):
                subject_of[n + k + 1] = materia
            n += count
        body = [i for i in range(start + 1, len(doc)) if i not in gab and 'Como tirar proveito' not in texts[i]
                and not re.match(r'\s*(RASCUNHO|REDAÇÃO)', texts[i])]
        lines = column_order([line for i in body for line in page_lines(doc[i], i)], doc[start].rect.width)
        questions, discarded = segment(lines, PROFILES['eear'])
        meta = {**row, 'dia': f'Versão {version}', 'letras': 'ABCD', 'gabarito_status': 'definitivo (oficial no caderno)'}
        made = emit(doc, questions, meta, lambda num: subject_of.get(num, ''), answers, PROFILES['eear'])
        for record in made:
            record['materia_evidencia'] = 'ordem da capa: ' + (order.group(1).strip() if order else '?') + '; 48 questões, 16 por matéria'
        records += made
        report.append({'arquivo': row['arquivo'], 'materia': f'Versão {version}', 'questoes': len(questions), 'objetivas': len(made),
                       'discursivas': 0, 'gabarito_linhas': len(answers), 'previstas_capa': n, 'descartes': len(discarded), **quality(made)})
    return records, report


EFOMM_DAYS = {'1º dia': [('Inglês', 20), ('Português', 20)], '2º dia': [('Matemática', 20), ('Física', 20)]}


def extract_efomm(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Compilado PS-EFOMM (terceiro; cadernos oficiais escaneados → OCR local). Cada dia começa no "QUESTIONÁRIO DAS PROVAS
    DE ..." (instruções com "20 questões de X e 20 de Y"); gabarito oficial definitivo no fim, cores lado a lado."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ocr_local
    records, report = [], []
    profile = PROFILES['efomm_ocr']
    for row in rows:
        if not row['tipo'].startswith('prova'):
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        color = re.search(r'prova (\w+),', ' '.join(normalize(doc[0].get_text()).split()))
        color = color.group(1).upper() if color else 'AZUL'
        mid = doc[1].rect.width / 2
        gab = [i for i in range(len(doc)) if 'GABARITO DEFINITIVO' in normalize(doc[i].get_text()) and i > 0]
        grids: dict[str, dict[int, str]] = {}
        for i in gab:
            words = doc[i].get_text('words')
            color_heads = sorted([w for w in words if w[4] == color], key=lambda w: w[1])
            for k, head in enumerate(color_heads):
                below = color_heads[k + 1][1] if k + 1 < len(color_heads) else 1e9
                table = [w for w in words if head[1] - 2 <= w[1] < below - 2]
                kind = '1º dia' if any(w[4].startswith('INGL') for w in table) else '2º dia'
                others = [w for w in words if abs(w[1] - head[1]) < 3 and w[4] != color and re.fullmatch(r'[A-ZÇ]{4,}', w[4]) and w[0] < head[0]]
                left = (max(o[2] for o in others) + head[0]) / 2 if others else head[0] - 20  # meio entre a cor vizinha e a nossa
                grids[kind] = pair_answers([w for w in table if w[0] >= left])
        days: list[tuple[str, list[int]]] = []
        for i in range(1, len(doc)):
            if i in gab or 'Como tirar proveito' in doc[i].get_text():
                continue
            full = ocr_page_lines_cached(ocr_local, doc, i)
            head = ' '.join(l.text for l in full)
            if re.search(r'QUESTION[ÁA]RIO DAS PROVAS', head):
                title = re.search(r'QUESTION[ÁA]RIO DAS PROVAS DE (\w+)', head)
                days.append(('1º dia' if title and title.group(1).startswith('INGL') else '2º dia', []))
                continue
            if days:
                days[-1][1].append(i)
        for day, pages in days:
            lines = [line for i in pages for line in ocr_columns(ocr_local, doc, i, mid)]
            questions, discarded = segment(lines, profile)
            subject_of, n = {}, 0
            for materia, count in EFOMM_DAYS[day]:
                for k in range(count):
                    subject_of[n + k + 1] = materia
                n += count
            answers = grids.get(day, {})
            meta = {**row, 'dia': f'{day} – {color.lower()}', 'gabarito_status': 'definitivo'}
            made = emit(doc, questions, meta, lambda num: subject_of.get(num, ''), answers, profile, all_objective=True)
            by_num = {q.numero: q for q in questions}
            for record in made:
                record['qualidade'].append('ocr')
                record['imagens'] = [i for i in record['imagens'] if i['tipo'] != 'recorte_questao'] + question_crops(doc, by_num[record['numero']], mid, following(questions, by_num[record['numero']]),
                                                                                                       block_end=subject_of.get(record['numero']) != subject_of.get(record['numero'] + 1))
                crop_figures(doc, record)
                record['materia_evidencia'] = 'instruções do caderno: ' + ', '.join(f'{m} {c}' for m, c in EFOMM_DAYS[day])
            records += made
            report.append({'arquivo': row['arquivo'], 'materia': f'{day} {color.lower()} (OCR)', 'questoes': len(questions), 'objetivas': len(made),
                           'discursivas': 0, 'gabarito_linhas': len(answers), 'previstas_capa': n, 'descartes': len(discarded), **quality(made)})
    return records, report


def extract_cn_comentada(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Colégio Naval 2018 (prova comentada de terceiro: só Português, 20 questões; 1ª parte = prova escaneada → OCR local).
    O gabarito do material é do professor ("cabe recurso na 19"), não o oficial: fica em `gabarito_terceiro` e a questão
    fica `gabarito_pendente`."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ocr_local
    records, report = [], []
    profile = PROFILES['en_ocr']
    for row in rows:
        if not row['tipo'].startswith('prova'):
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        texts = [normalize(page.get_text()) for page in doc]
        verify_cover(doc, row, ' '.join(texts[:2]))
        start = next(i for i, t in enumerate(texts) if 'SOMENTE A PROVA' in t)
        key_page = next(i for i in range(start + 1, len(doc)) if re.search(r'^\s*1\.\s*[A-E]\b', texts[i]))
        third = {int(n): l for n, l in re.findall(r'(\d{1,2})\.\s*([A-E])\b', texts[key_page])}
        lines = [l for i in range(start + 1, key_page) for l in merge_row_fragments(ocr_page_lines_cached(ocr_local, doc, i))]
        questions, discarded = segment(lines, profile)
        meta = {**row, 'dia': 'Português (1ª parte do material)', 'gabarito_status': 'pendente'}
        made = emit(doc, questions, meta, lambda num: 'Português', {}, profile, all_objective=True)
        by_num = {q.numero: q for q in questions}
        for record in made:
            record['qualidade'] = [f for f in record['qualidade'] if f != 'gabarito_ausente'] + ['gabarito_pendente', 'ocr']
            record['gabarito_terceiro'] = third.get(record['numero'])
            record['imagens'] = [i for i in record['imagens'] if i['tipo'] != 'recorte_questao'] + question_crops(doc, by_num[record['numero']], doc[0].rect.width, following(questions, by_num[record['numero']]))
            crop_figures(doc, record)
            record['materia_evidencia'] = 'material de terceiro só com a prova de Português'
        records += made
        report.append({'arquivo': row['arquivo'], 'materia': 'Português (OCR)', 'questoes': len(questions), 'objetivas': len(made),
                       'discursivas': 0, 'gabarito_linhas': 0, 'gabarito_terceiro_linhas': len(third), 'descartes': len(discarded), **quality(made)})
    return records, report


ESA_BLOCK = re.compile(r'^(A questão abaixo se encontra|APROVEITADA PARA|QUESTÃO:|Questão \d+\s*\()', re.I)
ESA_END = re.compile(r'^(Justificativa|Solução da questão|SOLUÇÃO DA QUESTÃO|Alternativa correta|Alternativa:|JUSTIFICATIVAS|Bibliografia|BIBLIOGRAFIA)', re.I)
ESA_SKIP = re.compile(r'^(\(Fl\.? ?\d|X? ?(Combatente|Música|Saúde)\b|Música$|Saúde$|\(? ?X? ?\)? ?Geral)', re.I)
ESA_ANSWER = re.compile(r'(?:solução da questão\s*[:(]?\s*(?:alternativa\s*)?|Alternativa:\s*)\(\s*([A-E])\s*\)'
                        r'|(?:resposta|alternativa correta|letra)\s*(?:é|:)?\s*(?:a\s+(?:alternativa|letra)\s*)?[“"(]?\s*([A-E])\s*[)”"]?(?=[\s.,;]|$)', re.I)
ESA_SUBJECT = re.compile(r'(?:Solução|SOLUÇÃO|Gabarito|GABARITO) das questões de ([A-Za-zÀ-ú]+(?: do Brasil)?)', re.I)


def extract_esa(raiz: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """ESA: compilado de terceiro com o documento oficial "Solução das questões" (2010–2016): cada questão traz enunciado,
    alternativas e a letra da solução oficial (gabarito oficial). Sem número de questão no documento: número = ordem
    dentro da matéria. 2008 (alternativas sem letra) e 2017–2018 (só a alternativa correta) não têm alternativas
    aproveitáveis e ficam só no relatório."""
    records, report = [], []
    profile = PROFILES['esa']
    for row in rows:
        if not row['tipo'].startswith('prova'):
            continue
        doc = fitz.open(os.path.join(raiz, row['arquivo']))
        verify_cover(doc, row)
        blocks: list[tuple[str, list[Line], str]] = []  # (matéria, linhas do enunciado+alternativas, texto da solução)
        subject = ''
        current: list[Line] | None = None
        closed = False
        solution: list[str] = []
        for i in range(1, len(doc)):
            text = normalize(doc[i].get_text())
            if 'Como tirar proveito' in text:
                continue
            for line in page_lines(doc[i], i):
                m = ESA_SUBJECT.search(line.text)
                if m:
                    subject = m.group(1).capitalize()
                if ESA_BLOCK.match(line.text):
                    if current is not None and not current and not closed:
                        pass  # "APROVEITADA PARA" seguido de "QUESTÃO:": mesmo bloco
                    elif current is not None:
                        blocks.append((block_subject, current, ' '.join(solution)))
                    if current is None or current or closed:
                        current, closed, solution, block_subject = [], False, [], subject
                    rest = re.sub(r'^(QUESTÃO:|Questão \d+\s*\([^)]*\))\s*', '', line.text, flags=re.I)
                    if rest != line.text and rest:
                        current.append(Line(line.page, line.x0, line.y0, line.x1, line.y1, rest, line.fonts))
                    continue
                if current is None:
                    continue
                if closed or ESA_END.match(line.text):
                    closed = True
                    solution.append(line.text)
                    continue
                if ESA_SKIP.match(line.text) or m or (profile.page_number_margin and re.fullmatch(r'\d{1,3}', line.text)):
                    continue
                current.append(line)
        if current is not None:
            blocks.append((block_subject, current, ' '.join(solution)))
        counters: dict[str, int] = {}
        made_all = []
        for materia, lines, sol in blocks:
            counters[materia] = counters.get(materia, 0) + 1
            q = Question(counters[materia], sorted({l.page for l in lines}) or [0], (lines[0].page, lines[0].y0) if lines else (0, 0), lines=lines)
            build_question(q, profile)
            if not q.alts:
                continue
            answer = ESA_ANSWER.search(sol)
            meta = {**row, 'dia': f'Solução oficial – {materia}', 'gabarito_status': 'definitivo (solução oficial ESA)'}
            letter = (answer.group(1) or answer.group(2)).upper() if answer else None
            record = to_record(q, meta, materia, letter, [])
            record['cobertura_texto'] = coverage(record, [w for l in lines for w in WORD.findall(fold(profile.alternative.sub(' ', l.text)))])
            if record['cobertura_texto'] < 0.9:
                record['qualidade'].append('cobertura_baixa')
            if not answer:
                record['qualidade'] = [f for f in record['qualidade'] if f != 'gabarito_ausente'] + ['gabarito_pendente']
            record['numero_criterio'] = 'ordem da questão na matéria, no documento de solução (o documento não numera)'
            made_all.append(record)
        records += made_all
        report.append({'arquivo': row['arquivo'], 'materia': 'Solução das questões (oficial)', 'questoes': len(blocks), 'objetivas': len(made_all),
                       'discursivas': 0, 'gabarito_linhas': sum(1 for r in made_all if r['gabarito']),
                       'por_materia': {k: sum(1 for r in made_all if r['materia'] == k) for k in counters},
                       'sem_alternativas': len(blocks) - len(made_all), **quality(made_all)})
    return records, report


OCR_CACHE: str | None = None  # pasta privada (0700) com o OCR por página; definida no main
_SHA_BY_PATH: dict[str, str] = {}


def ocr_page_lines_cached(ocr_local, doc, index: int, clip: tuple | None = None):
    """OCR local da página (ou de um recorte), com cache em disco (arquivos 0600) pela sha256 do PDF + página + DPI."""
    if not OCR_CACHE:
        return ocr_local.ocr_page_lines(doc[index], index, Line, normalize, clip=clip)
    key = _SHA_BY_PATH.get(doc.name)
    if key is None:
        with open(doc.name, 'rb') as handle:
            key = _SHA_BY_PATH[doc.name] = hashlib.sha256(handle.read()).hexdigest()
    suffix = '' if clip is None else '_c' + '-'.join(str(round(v)) for v in clip)
    path = os.path.join(OCR_CACHE, f'{key[:24]}_{index}_{ocr_local.DPI}{suffix}.json')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as handle:
            return [Line(d['page'], d['x0'], d['y0'], d['x1'], d['y1'], d['text'], tuple(d['fonts']),
                         tuple((t, tuple(xs)) for t, xs in d['spans'])) for d in json.load(handle)]
    lines = ocr_local.ocr_page_lines(doc[index], index, Line, normalize, clip=clip)
    write_private(path, json.dumps([{'page': l.page, 'x0': l.x0, 'y0': l.y0, 'x1': l.x1, 'y1': l.y1, 'text': l.text,
                                     'fonts': list(l.fonts), 'spans': [[t, list(xs)] for t, xs in l.spans]} for l in lines], ensure_ascii=False))
    return lines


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


EXTRACTORS = {'eear': extract_eear, 'ita': extract_ita, 'espcex': extract_espcex, 'ita_fase1': extract_ita_fase1, 'en': extract_en, 'ime': extract_ime, 'epcar': extract_epcar, 'efomm': extract_efomm, 'cn_comentada': extract_cn_comentada, 'esa': extract_esa}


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
    parser.add_argument('--ocr-cache', help='pasta privada do cache de OCR (padrão: <saida>/.ocr-cache)')
    parser.add_argument('--qc-dir', help='pasta com qc_*_b*.json (deduplicação contra o QConcursos)')
    args = parser.parse_args(argv)
    with open(os.path.join(args.raiz, 'inventario.csv'), encoding='utf-8-sig') as handle:
        inventory = list(csv.DictReader(handle, delimiter=';'))
    global IMAGE_DIR
    IMAGE_DIR = os.path.join(args.saida, 'imagens')
    os.makedirs(IMAGE_DIR, mode=0o700, exist_ok=True)
    global OCR_CACHE
    OCR_CACHE = args.ocr_cache or os.path.join(args.saida, '.ocr-cache')  # texto de prova: privado, como o staging
    os.makedirs(OCR_CACHE, mode=0o700, exist_ok=True)
    fixes = {}
    for item in args.ano_aplicacao:
        edition, year, evidence = item.split('=', 2)
        fixes[edition] = (year, evidence)
    records, report = [], []
    for group in args.grupo:
        profile, edition = group.split(':', 1)
        rows = [r for r in inventory if r['concurso_edicao'] == edition and r['arquivo']]  # linha sem arquivo = 'não encontrado'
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
