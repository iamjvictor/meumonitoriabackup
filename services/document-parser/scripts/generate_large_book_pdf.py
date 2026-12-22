"""Generate a synthetic "large book" PDF for memory/time measurements (no real document involved).

Mix of native-text pages (Helvetica, standard font) and scanned-like pages (JPEG of rendered text plus
noise). Sentences, a table and a heading deliberately cross page boundaries so batch seams are exercised.

Usage: python generate_large_book_pdf.py OUTPUT.pdf --pages 320 --scanned-every 2 --dpi 200
"""
from __future__ import annotations

import argparse
import io
import random
import textwrap
from pathlib import Path

WORDS = (
    "aluno professor energia massa velocidade reação equilíbrio solução ácido base molécula átomo "
    "célula tecido função derivada integral limite vetor matriz força trabalho calor temperatura "
    "pressão volume densidade onda frequência campo carga corrente resistência potencial história "
    "geografia literatura gramática texto leitura escrita análise síntese hipótese teoria prova"
).split()
WIDTH = 88  # characters per line at 10 pt inside A4 margins


def sentence(rng: random.Random, words: int = 14) -> str:
    body = " ".join(rng.choice(WORDS) for _ in range(words))
    return body[0].upper() + body[1:] + "."


def ascii_pdf_text(value: str) -> str:
    # Standard Type1 fonts with WinAnsi: keep Latin-1 and escape PDF string delimiters.
    return value.encode("latin-1", "replace").decode("latin-1").replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def paragraph(rng: random.Random, sentences: int = 4) -> list[str]:
    return textwrap.wrap(" ".join(sentence(rng) for _ in range(sentences)), WIDTH)


def page_lines(rng: random.Random, number: int, total: int) -> list[str]:
    """First line is the heading; '' separates paragraphs (layout models need realistic blocks)."""
    lines = [f"Capítulo {1 + (number - 1) // 20} - Seção {number}", ""]
    if number % 5 == 1 and number > 1:
        lines += ["página seguinte sem perder nenhuma palavra no caminho.", ""]
    if number % 10 == 1 and number > 1:
        lines += ["| item 6 | 42 | u6 |", "| item 7 | 43 | u7 |", ""]
    for _ in range(5):
        lines += paragraph(rng) + [""]
    if number % 10 == 0 and number < total:
        # Table that continues on the next page.
        lines += ["Tabela %d (continua)" % number, "| Grandeza | Valor | Unidade |"] + [f"| item {i} | {rng.randint(1, 999)} | u{i} |" for i in range(6)] + [""]
    if number % 5 == 0 and number < total:
        # Unfinished sentence that continues on the next page.
        lines.append("Esta frase atravessa a fronteira entre as páginas e continua na")
    return lines


def text_page_stream(lines: list[str]) -> bytes:
    out = ["BT", "/F1 16 Tf", "56 790 Td", f"({ascii_pdf_text(lines[0])}) Tj", "/F1 10 Tf", "13 TL", "T* T*"]
    for line in lines[1:]:
        out.append(f"({ascii_pdf_text(line)}) Tj T*" if line else "T*")
    out.append("ET")
    return "\n".join(out).encode("latin-1")


def scanned_jpeg(lines: list[str], dpi: int, rng: random.Random, quality: int) -> tuple[bytes, int, int]:
    from PIL import Image, ImageDraw, ImageFont
    width, height = int(8.27 * dpi), int(11.69 * dpi)
    image = Image.new("L", (width, height), 245)
    draw = ImageDraw.Draw(image)
    def font(points: int):
        try:
            return ImageFont.load_default(size=round(points * dpi / 72))
        except TypeError:
            return ImageFont.load_default()
    body, heading = font(10), font(16)
    x, y = round(56 * dpi / 72), round(52 * dpi / 72)
    line_height = round(13 * dpi / 72)
    draw.text((x, y), lines[0], fill=20, font=heading)
    y += 2 * line_height
    for line in lines[1:]:
        if line:
            draw.text((x, y), line, fill=20, font=body)
        y += line_height
    # Scanner-like noise so JPEG size resembles a real scan.
    noise = Image.effect_noise((width, height), 18).convert("L")
    image = Image.blend(image, noise, 0.12)
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=quality)
    return buffer.getvalue(), width, height


def build(output: Path, pages: int, scanned_every: int, dpi: int, quality: int, seed: int) -> None:
    rng = random.Random(seed)
    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog = add(b"")  # placeholder
    pages_obj = add(b"")  # placeholder
    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    kids = []
    for number in range(1, pages + 1):
        lines = page_lines(rng, number, pages)
        if scanned_every and number % scanned_every == 0:
            jpeg, width, height = scanned_jpeg(lines, dpi, rng, quality)
            image = add(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n" % (width, height, len(jpeg)) + jpeg + b"\nendstream")
            content = b"q 595 0 0 842 0 0 cm /Im1 Do Q"
            stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
            resources = b"<< /XObject << /Im1 %d 0 R >> >>" % image
        else:
            content = text_page_stream(lines)
            stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
            resources = b"<< /Font << /F1 %d 0 R >> >>" % font
        kids.append(add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 595 842] /Resources %s /Contents %d 0 R >>" % (pages_obj, resources, stream)))
    objects[catalog - 1] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages_obj
    objects[pages_obj - 1] = b"<< /Type /Pages /Count %d /Kids [%s] >>" % (len(kids), b" ".join(b"%d 0 R" % kid for kid in kids))

    with output.open("wb") as handle:
        handle.write(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
        offsets = []
        for index, body in enumerate(objects, start=1):
            offsets.append(handle.tell())
            handle.write(b"%d 0 obj\n" % index + body + b"\nendobj\n")
        xref = handle.tell()
        handle.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1))
        for offset in offsets:
            handle.write(b"%010d 00000 n \n" % offset)
        handle.write(b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, catalog, xref))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--pages", type=int, default=320)
    parser.add_argument("--scanned-every", type=int, default=2, help="0 = only native text")
    parser.add_argument("--dpi", type=int, default=200)
    parser.add_argument("--quality", type=int, default=85)
    parser.add_argument("--seed", type=int, default=20261222)
    args = parser.parse_args()
    build(args.output, args.pages, args.scanned_every, args.dpi, args.quality, args.seed)
    print(args.output.stat().st_size)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
