#!/usr/bin/env python3
"""Rodada 4 – Aeronáutica: Anexo B (Conteúdo Programático) das IE/EA do AFA (CFOAV) 2016, 2017, 2018, 2020, 2021, 2022 e do EPCAR (CPCAR)
2015, 2016, 2017, 2018, 2022. Fonte: cópias do Wayback Machine dos PDFs oficiais (fab.mil.br/cabine/concursos e ingresso.afaepcar.fab.mil.br).
CFOAV 2021: PDF digitalizado → texto limpo da IE/EA CFOINF 2021 (mesmo Anexo B; OCR local da CFOAV confere 99% do vocabulário).
Idempotente (não duplica edições); valida por script (disciplinas esperadas, linhas mínimas, sem campo vazio)."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rodada4_lib as L
BASE = os.path.dirname(os.path.abspath(__file__))
D = f"{BASE}/editais-oficiais/ie-terceiros/aeronautica/"
AFA = "AFA - CFOAV (Aspirante-a-Oficial Aviador/Intendente/Infante)"
EP = "EPCAR - CPCAR (Cadetes do Ar)"
PORTAL = "https://ingresso.afaepcar.fab.mil.br/"
FAB = "http://www.fab.mil.br/cabine/concursos/"
OBS_BASE = ("Fonte primária oficial (DEPENS/DIRENS), cópia arquivada no Wayback Machine ({ts}) do PDF publicado em {orig}; o site atual da FAB responde 403 "
            "a clientes automáticos (não contornado). Texto extraído do PDF original.")
SPECS = [
    dict(conc=AFA, fn="ie_ea_cfoav_cfoint_cfoinf_2016_wayback20151123001858.txt", ts="20151123001858", orig=FAB + "01_IE_CFOAV_CFOINT_CFOINF_2016_080915.pdf",
         ed="CFOAV 2016 (IE/EA CFOAV/CFOINT/CFOINF 2016; Portaria DEPENS nº 188-T/DE-2 de 23/04/2015; ingresso 2016)", kind="afa"),
    dict(conc=AFA, fn="ie_ea_cfoav2017_wayback20170110154108.txt", ts="20170110154108", orig=FAB + "01_IE_EA_CFOAV_2017_120516.pdf",
         ed="CFOAV 2017 (IE/EA CFOAV 2017; Portaria DEPENS nº 187-T/DE-2 de 31/03/2016; ingresso 2017)", kind="afa"),
    dict(conc=AFA, fn="ie_ea_cfoav2018_wayback20170329044329.txt", ts="20170329044329", orig=FAB + "IE_EA_CFOAV_2018.pdf",
         ed="CFOAV 2018 (IE/EA CFOAV 2018; Portaria DEPENS nº 100-T/DPL de 14/02/2017; ingresso 2018)", kind="afa"),
    dict(conc=AFA, fn="ie_ea_cfoav2020_wayback20240623065456.txt", ts="20240623065456", orig=FAB + "IE_EA_CFOAV_2020_100519.pdf",
         ed="CFOAV 2020 (IE/EA CFOAV 2020; Portaria DIRENS nº 56-T/DPL de 21/02/2019; ingresso 2020)", kind="afa"),
    dict(conc=AFA, fn="ie_ea_cfoinf2021_wayback20200713051703.txt", ts="20200713052612",
         orig="https://ingresso.afaepcar.fab.mil.br/pdf/read/oJfaZwRhED-4_ReCqEf2KdZaF6_bjFz23Y8qakbaSOL1ry3ubQWfVrXq4WltMqppOBVfGXhXvKSXIrl7E0CEqw.html",
         ed="CFOAV 2021 (IE/EA CFOAV 2021; Portaria DIRENS nº 38/DPE de 20/02/2020; ingresso 2021)", kind="afa",
         extra=" Texto limpo extraído da IE/EA CFOINF 2021 (Wayback 20200713051703), cujo Anexo B é o mesmo da IE/EA CFOAV 2021 (PDF digitalizado, conferido por OCR local: 99% de vocabulário em comum)."),
    dict(conc=AFA, fn="ie_ea_cfoav2022_wayback20220303103925.txt", ts="20220303103925", orig=FAB + "IE_EA_CFOAV_2022.pdf",
         ed="CFOAV 2022 (IE/EA CFOAV 2022; Portaria DIRENS nº 45/DCR de 15/03/2021; ingresso 2022)", kind="afa"),
    dict(conc=EP, fn="ie_ea_cpcar2015_wayback20140527083557.txt", ts="20140527083557", orig=FAB + "01_IE_EA_CPCAR_2015.pdf",
         ed="CPCAR 2015 (IE/EA CPCAR 2015; Portaria DEPENS nº 144-T/DE-2 de 06/05/2014; ingresso 2015)", kind="cpcar"),
    dict(conc=EP, fn="ie_ea_cpcar2016_wayback20160528094931.txt", ts="20160528094931", orig=FAB + "01_IE_EA_CPCAR_2016.pdf",
         ed="CPCAR 2016 (IE/EA CPCAR 2016; Portaria DEPENS nº 210-T/DE-2 de 07/05/2015; ingresso 2016)", kind="cpcar"),
    dict(conc=EP, fn="ie_ea_cpcar2017_wayback20160527183538.txt", ts="20160527183538", orig=FAB + "IE_EA_CPCAR%20_2017.pdf",
         ed="CPCAR 2017 (IE/EA CPCAR 2017; Portaria DEPENS nº 275-T/DE-2 de 09/05/2016; ingresso 2017)", kind="cpcar"),
    dict(conc=EP, fn="ie_ea_cpcar2018_wayback20170329044456.txt", ts="20170329044456", orig=FAB + "IE_EA_CPCAR_2018.pdf",
         ed="CPCAR 2018 (IE/EA CPCAR 2018; Portaria DEPENS nº 139-T/DPL de 16/03/2017; ingresso 2018)", kind="cpcar"),
    dict(conc=EP, fn="ie_ea_cpcar2022_wayback20220106205947.txt", ts="20220106205947", orig="https://www.fab.mil.br/cabine/concursos/IE_EA_CPCAR_2022_061221.pdf",
         ed="CPCAR 2022 (IE/EA CPCAR 2022; Portaria DIRENS nº 57/DCR de 24/03/2021, rev. 06/12/2021; ingresso 2022)", kind="cpcar"),
]
DISC = {"FÍSICA": "Física", "MATEMÁTICA": "Matemática", "LÍNGUA INGLESA": "Língua Inglesa", "LÍNGUA PORTUGUESA": "Língua Portuguesa"}
EXPECT = {"afa": {"Física", "Matemática", "Língua Inglesa", "Língua Portuguesa"}, "cpcar": {"Matemática", "Língua Inglesa", "Língua Portuguesa"}}
NOISE = re.compile(r"^(=== PAGINA|IE/EA CFO|IE/EA CPCAR|IE EA CFO|IE EA CPCAR|IE/EA|\d{1,3}$|Portaria D)")

def parse(sp):
    ls = [l.rstrip("\r") for l in open(D + sp["fn"], encoding="utf-8").read().splitlines()]
    cands = [i for i, l in enumerate(ls) if re.match(r"^\s*Anexo B\b.*Program", l, re.I) and "...." not in l]
    if not cands:
        cands = [i - 1 for i, l in enumerate(ls) if l.strip() == "1 LÍNGUA PORTUGUESA"]
    s = cands[-1]
    e = next(i for i in range(s + 1, len(ls)) if re.match(r"^\s*Anexo C\b", ls[i]))
    pg = 1
    for i in range(s, -1, -1):
        m = re.match(r"=== PAGINA (\d+)", ls[i])
        if m: pg = int(m.group(1)); break
    disc = top = None; cur = None; items = []; skip = False
    def flush():
        nonlocal cur
        if cur: items.append(cur)
        cur = None
    for l in ls[s + 1:e]:
        m = re.match(r"=== PAGINA (\d+)", l)
        if m: pg = int(m.group(1)); continue
        t = l.strip()
        if not t or NOISE.match(t): continue
        t = re.sub(r"^l\.(\d)", r"1.\1", t)
        m = re.match(r"^(\d{1,2}) ([A-ZÁÉÍÓÚÂÊÔÃÕÇ ]{4,})$", t)
        if m and m.group(2).strip() in DISC:
            flush(); disc = DISC[m.group(2).strip()]; top = None; skip = False; continue
        m = re.match(r"^(\d{1,2}\.\d{1,2}) ([A-ZÁÉÍÓÚÂÊÔÃÕÇ0-9 :,/\-\(\)]{4,})$", t)
        if m and disc:
            flush()
            if re.search(r"BIBLIOGRAFIA|REFER[ÊE]NCIAS", m.group(2)): skip = True; top = None; continue
            skip = False; top = f"{m.group(1)} {m.group(2).strip()}"
            cur = dict(disc=disc, top=top, txt=m.group(2).strip().capitalize(), pg=pg, head=True); continue
        if skip or not disc: continue
        m = re.match(r"^(\d{1,2}\.\d{1,2}\.\d{1,2}) (.+)$", t)
        if m and top:
            if cur and cur.get("head"): cur = None
            flush(); cur = dict(disc=disc, top=top, txt=m.group(2), pg=pg, head=False); continue
        if cur: cur["txt"] += " " + t
    flush()
    return items

def parse_cp(sp):
    ls = [l.rstrip("\r") for l in open(D + sp["fn"], encoding="utf-8").read().splitlines()]
    c = [i for i, l in enumerate(ls) if l.strip() == "1 LÍNGUA PORTUGUESA" and i > 800]
    s = c[-1]
    e = next(i for i in range(s + 1, len(ls)) if re.match(r"^\s*Anexo C\b", ls[i]))
    pg = 1
    for i in range(s, -1, -1):
        m = re.match(r"=== PAGINA (\d+)", ls[i])
        if m: pg = int(m.group(1)); break
    blocks = []; disc = None; skip = False; cur = None; head = None
    for l in ls[s:e]:
        m = re.match(r"=== PAGINA (\d+)", l)
        if m: pg = int(m.group(1)); continue
        t = l.strip()
        if not t or re.match(r"^(\d{1,3}$|IE[/ ]EA|Portaria)", t): continue
        m = re.match(r"^(\d) ([A-ZÁÉÍÓÚÃÇ ]+)$", t)
        if m and m.group(2).strip() in DISC:
            disc = DISC[m.group(2).strip()]; skip = False; cur = None; head = None; continue
        m = re.match(r"^(\d)\.(\d{1,2}) (.+)$", t)
        if m and disc:
            if re.fullmatch(r"(?i)BIBLIOGRAFIA", m.group(3).strip()): skip = True; cur = None; continue
            skip = False; cur = dict(disc=disc, top=f"{m.group(1)}.{m.group(2)}", txt=m.group(3), pg=pg, head=None); blocks.append(cur); continue
        m = re.match(r"^(\d)\.(\d{1,2})\.(\d{1,2}) (.+)$", t)
        if m and disc and not skip:
            par = next((b for b in reversed(blocks) if b["disc"] == disc and b["top"] == f"{m.group(1)}.{m.group(2)}"), None)
            if par:
                par.setdefault("subs", []).append(dict(txt=m.group(4), pg=pg)); cur = par["subs"][-1]; continue
        if cur is not None and not skip: cur["txt"] += " " + t
    out = []
    for b in blocks:
        if b.get("subs"):
            for sb in b["subs"]:
                out.append(dict(disc=b["disc"], top=f"{b['top']} {b['txt']}", txt=sb["txt"], pg=sb["pg"], head=False))
        else:
            tt = re.sub(r"\s+", " ", b["txt"]).strip()
            short = re.split(r"[:.]", tt)[0][:90]
            out.append(dict(disc=b["disc"], top=f"{b['top']} {short}", txt=tt, pg=b["pg"], head=False))
    return out

def main():
    allrows = []
    for sp in SPECS:
        rows = []
        for it in (parse(sp) if sp['kind']=='afa' else parse_cp(sp)):
            txt = re.sub(r"\s+", " ", it["txt"]).strip().replace("NET1SMO", "NETISMO")
            top = it["top"].replace("NET1SMO", "NETISMO")
            obs = OBS_BASE.format(ts=sp["ts"], orig=sp["orig"]) + sp.get("extra", "")
            rows.append(["Aeronáutica", sp["conc"], sp["ed"], "Comum (todas)", "Exame intelectual (escrita)", it["disc"], it["disc"], top, txt,
                         sp["orig"], f"Anexo B, disciplina '{it['disc']}', tópico '{top}', pág. {it['pg']} do PDF ({sp['fn']})", "alta", obs])
        from collections import Counter
        c = Counter(r[5] for r in rows)
        print(sp["ed"][:40], dict(c), len(rows))
        L.validate(rows, EXPECT[sp["kind"]], 40 if sp["kind"]=="afa" else 30)
        if sp["kind"] == "afa": assert c["Física"] >= 10 and c["Matemática"] >= 20, c
        allrows += rows
    if "--dry" in sys.argv: return
    print("adicionadas:", L.append_new("aeronautica.csv", allrows))

if __name__ == "__main__":
    main()
