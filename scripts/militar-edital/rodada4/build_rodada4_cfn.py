#!/usr/bin/env python3
"""Rodada 4 – CFN (C-FSD-FN): programa da prova escrita (Anexo C) dos editais publicados no DOU em 2017, 2018 e 2019, obtidos por cópia
do Wayback Machine do portal oficial inscricao.marinha.mil.br/marinhafn (confiança alta). Idempotente; valida por script."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rodada4_lib as L
BASE = os.path.dirname(os.path.abspath(__file__))
D = f"{BASE}/editais-oficiais/ie-terceiros/marinha/"
CONC = "CFN - Curso de Formação de Soldados Fuzileiros Navais (C-FSD-FN)"
SPECS = [
    dict(id=741, ts="20170713213826", ed="C-FSD-FN Turmas I e II/2018 (aplicação 2017, ingresso 2018, Edital publicado no DOU nº 29 de 09/02/2017)", ano=2017),
    dict(id=836, ts="20190110214455", ed="C-FSD-FN Turmas I e II/2019 (aplicação 2018, ingresso 2019, Edital publicado no DOU nº 34 de 20/02/2018)", ano=2018),
    dict(id=1125, ts="20250722214315", ed="C-FSD-FN Turmas I e II/2020 (aplicação 2019, ingresso 2020, Edital publicado no DOU nº 35 de 19/02/2019)", ano=2019),
]
NOISE = re.compile(r"^(=== PAGINA|-\s*\d+\s*-$|Marinha do Brasil – Comando|\(Continuação do Edital|Formação de Soldados|[-\s]{10,}$|\.{5,})")
ITEM = re.compile(r"^((?:[IVXL]\s?){1,8})\s*[–-]\s*(.*)$")

def roman(s):
    return re.sub(r"\s+", "", s)

def parse(sp):
    fn = f"cfn_marinhafn_id{sp['id']}_wayback.txt"
    ls = open(D + fn, encoding="utf-8").read().splitlines()
    a = next(i for i, l in enumerate(ls) if l.strip() == "ANEXO C")
    b = next(i for i in range(a + 1, len(ls)) if ls[i].strip() == "ANEXO D")
    pg = 1
    for i in range(a, -1, -1):
        m = re.match(r"=== PAGINA (\d+)", ls[i])
        if m: pg = int(m.group(1)); break
    disc = None; cur = None; items = []
    def flush():
        nonlocal cur
        if cur: items.append(cur)
        cur = None
    for l in ls[a + 2:b]:
        m = re.match(r"=== PAGINA (\d+)", l)
        if m: pg = int(m.group(1)); continue
        s = l.strip()
        if not s or NOISE.match(s): continue
        if s in ("Matemática", "Língua Portuguesa"):
            flush(); disc = s; continue
        if disc is None: continue
        m = ITEM.match(s)
        if m and (cur is None or True):
            flush(); cur = dict(disc=disc, rom=roman(m.group(1)), txt=m.group(2), pg=pg); continue
        if cur: cur["txt"] += " " + s
    flush()
    out = []
    for it in items:
        txt = re.sub(r"\s+", " ", it["txt"]).strip()
        m = re.match(r"^(.{3,90}?)\s+[–-]\s+(.+)$", txt)
        if m: title, body = m.group(1), m.group(2)
        else:
            m = re.match(r"^([^:]{3,90}):\s*(.*)$", txt)
            title, body = (m.group(1), m.group(2)) if m else (txt.rstrip(". "), "")
        out.append((it["disc"], f"{it['rom']} - {title.strip().rstrip(':')}", body.strip() or txt, it["pg"]))
    return out

MU = [
    dict(id=752, ts="20170713213826", ed="C-FSG-MU-CFN 2018 (aplicação 2017, ingresso 2018, Edital publicado no DOU nº 50 de 14/03/2017)", ano=2017),
    dict(id=847, ts="20190207044841", ed="C-FSG-MU-CFN 2019 (aplicação 2018, ingresso 2019, Edital publicado no DOU nº 45 de 07/03/2018)", ano=2018),
    dict(id=965, ts="20240709080726", ed="C-FSG-MU-CFN 2020 (aplicação 2019, ingresso 2020, Edital publicado no DOU nº 54 de 20/03/2019, retificado no DOU nº 60 de 28/03/2019)", ano=2019),
]
CONC_MU = "CFN - Curso de Formação de Sargentos Músicos (C-FSG-MU-CFN)"

def parse_mu(sp):
    fn = f"cfn_marinhafn_id{sp['id']}_wayback.txt"
    ls = [l.strip() for l in open(D + fn, encoding="utf-8").read().splitlines()]
    i = next(k for k, l in enumerate(ls) if "Questões objetivas abordando os seguintes assuntos" in l)
    j = next(k for k in range(i + 1, len(ls)) if re.match(r"^4\.1\.1\.2", ls[k]))
    music = re.sub(r"\s+", " ", " ".join(l for l in ls[i + 1:j] if not NOISE.match(l))).strip()
    k = next(k for k in range(j, len(ls)) if re.match(r"^4\.1\.1\.[3-9]", ls[k]) and "Expressão Escrita" in " ".join(ls[k:k + 3]))
    e = next(m for m in range(k + 1, len(ls)) if re.match(r"^4\.1\.[2-9]|^4\.2", ls[m]))
    red = re.sub(r"\s+", " ", " ".join(l for l in ls[k:e] if not NOISE.match(l))).strip()
    return music, red, fn

def rows_mu():
    out = []
    for sp in MU:
        music, red, fn = parse_mu(sp)
        url = f"https://www.inscricao.marinha.mil.br/marinhafn/Edital.pdf?id_file={sp['id']}" if sp["id"] != 965 else "https://www.inscricao.marinha.mil.br/marinhafn/Edital%20Retificado.pdf?id_file=965"
        obs = (f"Fonte primária oficial CPesFN (portal inscricao.marinha.mil.br/marinhafn, id_file={sp['id']}), obtida por cópia arquivada no Wayback Machine ({sp['ts']}); "
               f"o servidor atual do CPesFN responde 403 (não contornado). Aplicação em {sp['ano']}.")
        out.append(["Marinha", CONC_MU, sp["ed"], "Música (Sargento Músico)", "Exame de Escolaridade (Prova Específica de Música - objetiva)", "Prova Específica de Música",
                    "Teoria e História da Música", "Assuntos da Prova Específica de Música (item 4.1.1.1)", music, url,
                    f"Item 4.1.1.1 do edital ({fn})", "alta", obs])
        out.append(["Marinha", CONC_MU, sp["ed"], "Música (Sargento Músico)", "Exame de Escolaridade (Prova de Expressão Escrita - discursiva)", "Prova de Expressão Escrita",
                    "Redação", "Redação dissertativa (item 4.1.1.3)", red, url, f"Item 4.1.1.3 do edital ({fn})", "alta", obs])
    return out

def main():
    rows = []
    for sp in SPECS:
        fn = f"cfn_marinhafn_id{sp['id']}_wayback.txt"
        url = f"https://www.inscricao.marinha.mil.br/marinhafn/Edital.pdf?id_file={sp['id']}"
        obs = (f"Fonte primária oficial CPesFN (portal inscricao.marinha.mil.br/marinhafn, id_file={sp['id']}), obtida por cópia arquivada no Wayback Machine "
               f"({sp['ts']}); o servidor atual do CPesFN não mantém editais antigos (marinha.mil.br/cpesfn responde 403, não contornado) e o DOU responde 403. "
               f"Aplicação em {sp['ano']}; 50 questões (25 Língua Portuguesa + 25 Matemática).")
        for disc, top, sub, pg in parse(sp):
            rows.append(["Marinha", CONC, sp["ed"], "Soldado Fuzileiro Naval", "Exame de Escolaridade (Prova Escrita Objetiva)", disc, disc, top, sub, url,
                         f"Anexo C, {disc}, item '{top}', pág. {pg} do PDF ({fn})", "alta", obs])
    from collections import Counter
    for sp in SPECS:
        sub = [r for r in rows if r[2] == sp["ed"]]
        print(sp["ano"], Counter(r[5] for r in sub))
        L.validate(sub, {"Matemática", "Língua Portuguesa"}, 15)
    if "--show" in sys.argv:
        for r in rows[:60]: print(r[2][:20], r[5][:6], "|", r[7][:50], "|", r[8][:60])
    mu = rows_mu()
    L.validate(mu, {"Prova Específica de Música", "Prova de Expressão Escrita"}, 2)
    assert all("acordes" in r[8] and "andamento" in r[8] for r in mu if r[5] == "Prova Específica de Música")
    rows += mu
    if "--show" in sys.argv:
        for r in mu: print(r[2][:18], r[5][:20], "|", r[8][:130])
    if "--dry" in sys.argv: return
    print("adicionadas:", L.append_new("marinha-exercito.csv", rows))

if __name__ == "__main__":
    main()
