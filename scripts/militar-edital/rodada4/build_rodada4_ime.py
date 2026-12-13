#!/usr/bin/env python3
"""Rodada 4 – IME (CFG/Ativa): programa dos editais CFG 2020/2021 (Edital nº 2/2020), 2023/2024 (nº 2/2023) e 2025/2026 (nº 2/2025).
Cópias de terceiros (Estratégia Militares / Direção Concursos) da impressão do DOU → confiança média. Idempotente; valida por script."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rodada4_lib as L
BASE = os.path.dirname(os.path.abspath(__file__))
D = f"{BASE}/editais-oficiais/ie-terceiros/exercito/"
CONC = "IME - Curso de Formação e Graduação de Oficiais Engenheiros Militares (CFG Ativa e Reserva)"
DISC = {"MATEMÁTICA": "Matemática", "FÍSICA": "Física", "QUÍMICA": "Química", "PORTUGUÊS": "Português", "INGLÊS": "Inglês"}
NOISE = re.compile(r"^(At é$|\d{1,2}º? ?[A-Z]{3}( \d{2}| a)?$|[A-Z]{3} \d{2}$|=== PAGINA|\d\d/\d\d/\d{4} EDITAL|https://www\.in\.gov|ISSN 1677|Nº \d+, |Este documento pode|http://www\.in\.gov|Documento assinado|que institui|\s*\d+\s*$|\d{10,}$|Seção 3)")

SPECS = [
    dict(fn="ime_cfg2020_edital2_ativa_estrategia.txt", pick=0,
         ed="CA CFG 2020/2021 (Edital nº 2 de 08/06/2020, CFG/Ativa; 1ª fase 11/10/2020)",
         url="https://dhg1h5j42swfq.cloudfront.net/2020/08/31182513/CFG-Ativa.pdf",
         obs="Cópia de terceiro (Estratégia Concursos) da impressão do DOU de 09/06/2020 (Edital nº 2/2020, CFG/Ativa; o edital da Reserva, nº 2 de 09/06/2020, traz a mesma relação de assuntos). O site ime.eb.mil.br não foi acessado (certificado inválido) e o DOU responde 403; confirmar com o MIC oficial."),
    dict(fn="ime_cfg2023_edital2_direcao.txt", pick=0,
         ed="CA CFG 2023/2024 (Edital nº 2 de 17/05/2023, CFG/Ativa)",
         url="https://cdn.direcaoconcursos.com.br/uploads/2023/05/Edital-IME_2.pdf",
         obs="Cópia de terceiro (Direção Concursos) da impressão do DOU de 18/05/2023 (Edital nº 2/2023, CFG/Ativa; o nº 3/2023, da Reserva, está em ime_cfg2023_edital3_reserva_direcao.pdf). O site ime.eb.mil.br não foi acessado (certificado inválido) e o DOU responde 403; confirmar com o MIC oficial."),
    dict(fn="ime_cfg2025_editais2e3_direcao.txt", pick=0,
         ed="CA CFG 2025/2026 (Edital nº 2 de 19/05/2025, CFG/Ativa)",
         url="https://cdn.direcaoconcursos.com.br/uploads/2025/05/edital-IME-Engenheiros.pdf",
         obs="Cópia de terceiro (Direção Concursos) da impressão do DOU de 20/05/2025 (Edital nº 2/2025, CFG/Ativa; o nº 3/2025, da Reserva, está no mesmo arquivo). O site ime.eb.mil.br não foi acessado (certificado inválido) e o DOU responde 403; confirmar com o MIC oficial."),
]

def parse(fn, pick):
    t = open(D + fn, encoding="utf-8").read()
    t = re.sub(r"(?<![IVX\s])(?=(?:I{1,3}|IV|V) - (?:MATEMÁTICA|FÍSICA|QUÍMICA|PORTUGUÊS|INGLÊS):)", "\n", t)
    t = re.sub(r"(?<=[a-zçãõáéíóú;)])\.(?=\d{1,2}\.\s*[A-ZÁÉÍÓÚÂÊ])", ".\n", t)
    L0 = t.splitlines()
    starts = [i for i, l in enumerate(L0) if l.startswith("RELAÇÃO DE ASSUNTOS PARA OS EXAMES INTELECTUAIS")]
    s = starts[pick]
    e = next(i for i in range(s + 1, len(L0)) if L0[i].strip() == "ANEXO D")
    page = 1
    for i in range(s, -1, -1):
        m = re.match(r"=== PAGINA (\d+)", L0[i])
        if m: page = int(m.group(1)); break
    disc = None; n = None; buf = []; items = []; pre = []; pg = page
    def flush():
        nonlocal buf, n
        if disc and n is not None:
            items.append((disc, n, re.sub(r"\s+", " ", " ".join(buf)).strip(), pg0))
        buf = []
    pg0 = page
    for l in L0[s + 1:e]:
        m = re.match(r"=== PAGINA (\d+)", l)
        if m: pg = int(m.group(1)); continue
        sl = l.strip()
        if not sl or NOISE.match(sl): continue
        m = re.match(r"^(?:I|II|III|IV|V)\s*-\s*(MATEMÁTICA|FÍSICA|QUÍMICA|PORTUGUÊS|INGLÊS)\s*:?\s*$", sl)
        if m:
            flush(); disc = DISC[m.group(1)]; n = None; pre = []; continue
        if disc is None: continue
        m = re.match(r"^(\d{1,2})\s*[.)]\s*(.*)$", sl)
        if m and (n is None or int(m.group(1)) == n + 1 or int(m.group(1)) == 1):
            flush(); n = int(m.group(1)); buf = pre + [m.group(2)]; pre = []; pg0 = pg; continue
        if n is None: pre.append(sl); continue
        buf.append(sl)
    flush()
    out = []
    for i, (d, n, txt, pg_) in enumerate(items):
        nxt = items[i + 1] if i + 1 < len(items) else None
        while True:
            m = re.search(rf"\.\s+{n + 1}\.\s*(?=[A-ZÁÉÍÓÚÂÊ])", txt)
            if m and not (nxt and nxt[0] == d and nxt[1] == n + 1):
                out.append((d, n, txt[:m.start() + 1].strip(), pg_)); txt = txt[m.end():].strip(); n += 1
            else:
                break
        out.append((d, n, txt, pg_))
    return out

def main():
    rows = []
    for sp in SPECS:
        for disc, n, txt, pg in parse(sp["fn"], sp["pick"]):
            m = re.match(r"^([^:.]{3,90}?):\s*(.+)$", txt)
            if m: top, sub = f"{n}. {m.group(1).strip()}", m.group(2).strip()
            else:
                first = re.split(r"(?<=[.;])\s", txt, 1)[0]
                top, sub = f"{n}. {first[:100].rstrip('. ')}", txt
            rows.append(["Exército", CONC, sp["ed"], "Comum (CFG/Ativa e CFG/Reserva)", "Exame Intelectual (1ª Fase objetiva e 2ª Fase discursiva)",
                         disc, disc, top, sub, sp["url"],
                         f"Anexo C (Relação de assuntos para os exames intelectuais), {disc}, item {n}, pág. {pg} do PDF ({sp['fn']})", "média", sp["obs"]])
    from collections import Counter
    c = Counter((r[2][:22], r[5]) for r in rows)
    for k, v in sorted(c.items()): print(v, k)
    for sp in SPECS:
        sub = [r for r in rows if r[2] == sp["ed"]]
        L.validate(sub, {"Matemática", "Física", "Química", "Português", "Inglês"}, 50)
        for d in ("Matemática", "Física", "Química"):
            nums = [int(r[7].split(".")[0]) for r in sub if r[5] == d]
            assert nums == list(range(1, len(nums) + 1)), (sp["ed"][:20], d, nums)
        assert sum(1 for r in sub if r[5] == "Matemática") >= 12
        assert sum(1 for r in sub if r[5] == "Química") >= 20
    if "--show" in sys.argv:
        for r in rows:
            if r[5] in ("Português", "Inglês"): print(r[2][:18], r[5], "|", r[7][:70], "|", r[8][:70])
    if "--dry" in sys.argv: return
    print("adicionadas:", L.append_new("marinha-exercito.csv", rows))

if __name__ == "__main__":
    main()
