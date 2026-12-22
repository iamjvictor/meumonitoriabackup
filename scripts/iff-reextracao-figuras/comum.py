"""Constantes compartilhadas da reextração de figuras do IFF."""
import os
PDF = '/Users/joaovictor/OpenBot/Shared/Relatorios/iff-figuras-ausentes-20261222/origem/provas.pdf'
PDF_SHA256 = '539596cf78e5fd93815f1d8d3e8084fd753839f95311c5e4e7710961988d5a52'
REL = '/Users/joaovictor/OpenBot/Shared/Relatorios/iff-reextracao-figuras-20261222'
TRAB = os.path.join(REL, 'trabalho')
DPI = 200
# Primeira e última página de questões por edição (página física do PDF), ampliadas em 1 para pegar textos de apoio.
EDICOES = {2010: (4, 27), 2011: (33, 58), 2012: (61, 81), 2013: (86, 110), 2014: (118, 145), 2015: (152, 182),
           2016: (191, 228), 2017: (238, 273), 2018: (283, 315), 2019: (324, 352), 2020: (361, 390), 2023: (398, 426)}
ORDEM_LOTES = [2014, 2015, 2016, 2017, 2018, 2020, 2019, 2010, 2011, 2012, 2013, 2023]
def paginas(ano):
    s, e = EDICOES[ano]
    return list(range(s - 1, e + 2))
