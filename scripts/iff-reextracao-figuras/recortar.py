"""Visualização para conferência. Sem anotações azuis.
  python recortar.py faixa PAGINA Y0 Y1 [DPI]           -> faixa horizontal inteira da página (padrão 150 dpi)
  python recortar.py caixa PAGINA X0 Y0 X1 Y1 [DPI]     -> recorte exato em pontos (padrão 200 dpi), como sairá a figura
Coordenadas em pontos do PDF (página A4 = 595 x 842). Imprime o caminho do PNG gerado em /tmp/iff-conferencia/.
"""
import os, sys, pymupdf
sys.path.insert(0, os.path.dirname(__file__))
from comum import PDF
os.makedirs('/tmp/iff-conferencia', exist_ok=True)
d = pymupdf.open(PDF)
modo, p = sys.argv[1], int(sys.argv[2])
g = d[p - 1]
if modo == 'faixa':
    y0, y1 = float(sys.argv[3]), float(sys.argv[4]); dpi = int(sys.argv[5]) if len(sys.argv) > 5 else 150
    r = pymupdf.Rect(0, y0, g.rect.width, y1)
else:
    r = pymupdf.Rect(*map(float, sys.argv[3:7])); dpi = int(sys.argv[7]) if len(sys.argv) > 7 else 200
out = f'/tmp/iff-conferencia/{modo}-p{p}-' + '-'.join(str(round(v)) for v in r) + f'-{dpi}.png'
g.get_pixmap(dpi=dpi, clip=r, annots=False).save(out)
print(out)
