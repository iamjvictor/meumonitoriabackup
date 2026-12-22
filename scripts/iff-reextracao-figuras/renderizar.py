"""Renderiza as páginas das provas a 200 dpi sem as anotações azuis de assunto e confere o hash do PDF."""
import hashlib, os, sys, pymupdf
sys.path.insert(0, os.path.dirname(__file__))
from comum import PDF, PDF_SHA256, TRAB, DPI, EDICOES, paginas
h = hashlib.sha256(open(PDF, 'rb').read()).hexdigest()
assert h == PDF_SHA256, f'PDF diferente: {h}'
d = pymupdf.open(PDF)
os.makedirs(os.path.join(TRAB, 'paginas'), exist_ok=True)
n = 0
for ano in EDICOES:
    for p in paginas(ano):
        out = os.path.join(TRAB, 'paginas', f'p{p:03d}.png')
        if not os.path.exists(out):
            d[p - 1].get_pixmap(dpi=DPI, annots=False).save(out); n += 1
print('renderizadas', n)
