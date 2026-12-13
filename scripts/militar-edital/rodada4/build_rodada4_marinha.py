#!/usr/bin/env python3
"""Rodada 4 – Marinha: programa do PS EFOMM/2023 (Anexo III do edital completo de 27/05/2022; PDF digitalizado, texto por OCR local
do macOS Vision). Idempotente: remove a linha-lacuna do PS EFOMM/2023 (confiança baixa) e acrescenta o programa (alta)."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rodada4_lib as L
BASE = os.path.dirname(os.path.abspath(__file__))
FN = "editais-oficiais/ie-terceiros/marinha/efomm_ps2023_edital_completo_wayback20220610022832_OCR.txt"
ED = "PS EFOMM/2023 (aplicação 20 e 21/08/2022, ingresso jan/2023, Edital DPC de 27/05/2022)"
CONC = "CIAGA - Processo Seletivo EFOMM (Oficiais da Marinha Mercante)"
URL = "https://www.inscricao.marinha.mil.br/ciaga/EDITAL%20COMPLETO.pdf?id_file=176"
FASE = "Exame de Conhecimentos (1º Dia: Português, Inglês e Redação, 2º Dia: Matemática e Física)"
OBS = ("Fonte primária oficial DPC/CIAGA (Edital completo de 27/05/2022, id_file=176 do portal inscricao.marinha.mil.br), obtida por cópia arquivada "
       "no Wayback Machine (20220610022832). O PDF é digitalizado: texto extraído por OCR local (sem serviço externo); possíveis erros de grafia. Edital simplificado do DOU (18/05/2022): id_file=177.")
DISC = {"INGLES": "Inglês", "INGLÊS": "Inglês", "PORTUGUÊS": "Língua Portuguesa", "MATEMÁTICA": "Matemática", "FÍSICA": "Física"}

def parse():
    ls = open(os.path.join(BASE, FN), encoding="utf-8").read().splitlines()
    a = [i for i, l in enumerate(ls) if l.strip() == "ANEXO III"][-1]
    b = next(i for i in range(a + 1, len(ls)) if ls[i].strip() == "ANEXO IV")
    page = 1
    for i in range(a, -1, -1):
        m = re.match(r"=== PAGINA (\d+)", ls[i])
        if m: page = int(m.group(1)); break
    disc = top = None; buf = []; out = []
    def flush():
        nonlocal buf
        if disc and top:
            txt = re.sub(r"\s+", " ", " ".join(buf)).strip() or top
            out.append((disc, top, txt, pg))
        buf = []
    pg = page
    for l in ls[a + 2:b]:
        s = l.strip()
        m = re.match(r"=== PAGINA (\d+)", s)
        if m: pg = int(m.group(1)); continue
        if not s or re.match(r"^-?\s*\d+ de \d+\s*-?$", s): continue
        m = re.match(r"^[1-4]\.0-\s*(\S+)", s)
        if m and m.group(1).upper() in DISC:
            flush(); disc = DISC[m.group(1).upper()]; top = None; first = True; continue
        if disc and re.match(r"^(?:[IVX]+|1)\s*-\s*[A-ZÀ-Ý][A-ZÀ-Ý ,.\-/ÇÃÕ]{3,}$", s) or (disc and top is None and re.match(r"^[A-ZÀ-Ý][A-ZÀ-Ý ,.]{6,}$", s)):
            flush()
            m2 = re.match(r"^(?:([IVX]+|1)\s*-\s*)?(.+)$", s)
            ro = {"1": "I", None: "I"}.get(m2.group(1), m2.group(1))
            top = f"{ro} - {m2.group(2).strip()}"; continue
        if disc and top: buf.append(s)
    flush()
    return out

def main():
    items = parse()
    rows = []
    for disc, top, txt, pg in items:
        mat = "Redação" if "REDAÇÃO" in top.upper() else disc
        rows.append(["Marinha", CONC, ED, "Comum (Náutica e Máquinas)", FASE, disc, mat, top, txt, URL,
                     f"Anexo III, {disc}, seção '{top}', pág. {pg} do PDF (OCR: efomm_ps2023_edital_completo_wayback20220610022832_OCR.txt)", "alta", OBS])
    from collections import Counter
    print(Counter(r[5] for r in rows), len(rows))
    L.validate(rows, {"Inglês", "Língua Portuguesa", "Matemática", "Física"}, 20)
    for r in rows: print(r[5], "|", r[7][:50], "|", r[8][:60])
    if "--dry" in sys.argv: return
    p = os.path.join(BASE, "marinha-exercito.csv")
    allr = L.read("marinha-exercito.csv")
    kept = [r for r in allr if not (r[2].startswith("PS EFOMM/2023 (aplicação 2022 no banco") and r[11] == "baixa")]
    print("linha-lacuna removida:", len(allr) - len(kept))
    import csv
    open_rows = kept
    if not any(r[2] == ED for r in open_rows):
        open_rows = kept + rows
    with open(p, "w", newline="", encoding="utf-8") as f:
        csv.writer(f, delimiter=";", lineterminator="\r\n").writerows(open_rows)
    print("total linhas:", len(open_rows) - 1)

if __name__ == "__main__":
    main()
