"""OCR local (macOS Vision, sem rede) para PDFs sem camada de texto (ex.: ITA 2026/2027 fase 1, texto em curvas).

Devolve linhas no mesmo formato de extrair_provas.Line, em coordenadas do PDF (pt, origem no topo).
"""
from __future__ import annotations

DPI = 200  # 300 dpi fica ~50x mais lento no Vision sem ganho visível


def ocr_page_lines(page, page_index: int, line_cls, normalize, languages=('pt-BR', 'en-US'), clip=None):
    """`clip` (x0, y0, x1, y1 em pt) lê só um pedaço da página, ex.: uma coluna — o Vision junta linhas de colunas vizinhas."""
    import Quartz  # noqa: F401  (carrega CoreGraphics)
    import Vision
    from Foundation import NSData

    import fitz  # type: ignore
    rect = fitz.Rect(*clip) if clip else page.rect
    pix = page.get_pixmap(dpi=DPI, clip=rect)
    png = pix.tobytes('png')
    data = NSData.dataWithBytes_length_(png, len(png))
    handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(data, None)
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    request.setRecognitionLanguages_(list(languages))
    request.setUsesLanguageCorrection_(True)
    ok, error = handler.performRequests_error_([request], None)
    if not ok:
        raise RuntimeError(f'OCR falhou na página {page_index + 1}: {error}')
    width, height = rect.width, rect.height
    out = []
    for obs in request.results() or []:
        candidate = obs.topCandidates_(1)
        if not candidate:
            continue
        text = normalize(str(candidate[0].string()))
        if not text:
            continue
        box = obs.boundingBox()  # normalizado, origem embaixo à esquerda
        x0 = rect.x0 + box.origin.x * width
        x1 = rect.x0 + (box.origin.x + box.size.width) * width
        y1 = rect.y0 + (1 - box.origin.y) * height
        y0 = y1 - box.size.height * height
        # posição de cada caractere aproximada pela largura média (suficiente para achar marcadores de alternativa)
        step = (x1 - x0) / max(1, len(text))
        out.append(line_cls(page_index, x0, y0, x1, y1, text, ('OCR',), ((text, tuple(x0 + step * i for i in range(len(text)))),)))
    out.sort(key=lambda line: (round(line.y0 / 3), line.x0))
    return out
