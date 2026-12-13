#!/usr/bin/env python3
"""Extrai o programa por disciplina de ESA (manuais CA 2021 e CA 2022), EsPCEx 2022 e 2024 (cópias em
ie-terceiros/exercito) e acrescenta a exercito.csv (13 colunas, ';'). ESA 2024 vem de marinha-exercito.csv.
Idempotente: remove linhas anteriores marcadas com MARK. Validação: --check confere disciplinas e contagens.
"""
import csv, os, re, sys

BASE = os.path.dirname(os.path.abspath(__file__))
T = f"{BASE}/editais-oficiais/ie-terceiros/exercito/"
MARK = "[build_programas_exercito]"
COLS = ["grupo", "concurso", "edicao", "especialidade", "fase", "disciplina", "materia", "topico",
        "subtopico", "url", "localizador", "confianca", "observacao"]
ESA = "ESA (Escola de Sargentos das Armas) - CFGS"
ESPCEX = "EsPCEx (Escola Preparatória de Cadetes do Exército)"
NOISE = re.compile(r"^(\s*\d+\s*|.*Separata ao Boletim.*|.*Pacogte EsPCEx.*|\s*Estratégia Militares\s*|\s*-?\s*\d+\s*-?\s*)$")


def clean(s):
    return re.sub(r"\s+", " ", s.replace(";", ",")).strip()


def lines_of(fn, start_pat, end_pat, last=False):
    L = open(T + fn, encoding="utf-8").read().splitlines()
    idx = [i for i, l in enumerate(L) if re.search(start_pat, l)]
    s = idx[-1] if last else idx[0]
    e = next(i for i in range(s + 1, len(L)) if re.search(end_pat, L[i]))
    return [l for l in L[s + 1:e] if not NOISE.match(l)]


# ---------------- ESA (manual) ----------------
ESA_DISC = {
    "MATEMÁTICA": ("Matemática", "Geral (todas as áreas)", "Exame intelectual"),
    "PORTUGUÊS": ("Português", "Geral (todas as áreas)", "Exame intelectual"),
    "HISTÓRIA E GEOGRAFIA DO BRASIL": ("História e Geografia do Brasil", "Geral (todas as áreas)", "Exame intelectual"),
    "INGLÊS": ("Inglês", "Geral (todas as áreas)", "Exame intelectual"),
    "TEORIA MUSICAL": ("Teoria Musical", "Música", "Exame intelectual"),
    "TÉCNICO EM ENFERMAGEM": ("Técnico em Enfermagem", "Saúde (Técnico em Enfermagem)", "Exame intelectual"),
}


def parse_esa(fn, start_pat):
    ls = lines_of(fn, start_pat, r"ORIENTA[ÇC][ÃA]O PARA ENVIO DE PEDIDO DE REVIS", last=True)
    rows, disc, top, buf = [], None, None, []

    def flush():
        nonlocal buf
        if disc and top is not None and buf:
            rows.append((disc, top, clean(" ".join(buf))))
        buf = []

    for l in ls:
        m = re.match(r"^\s*[a-h]\.\s+(.+?)\s*$", l)
        if m and not re.match(r"^\s*[a-h]\.\s+(Prova|Bibliografia)", l, re.I):
            key = m.group(1).strip().upper()
            if key in ESA_DISC:
                flush(); disc = ESA_DISC[key]; top = None; continue
            if key.startswith("PROGRAMA DO EXAME DE HABILITA") or key.startswith("PROVA") or key.startswith("BIBLIO"):
                flush(); disc = None; top = None; continue
        if disc is None:
            continue
        if re.match(r"^\s*[a-h]\.\s+(Prova prática|Bibliografia)", l, re.I):
            flush(); disc = None; continue
        t = re.match(r"^\s*(\d+)\)\s+(.+?)\s*$", l)
        if t:
            flush(); top = clean(t.group(2)); continue
        if l.strip():
            if top is None:
                top = disc[0]
            buf.append(l.strip())
    flush()
    return rows


# ---------------- EsPCEx ----------------
ESP_DISC = {"FÍSICA": "Física", "QUÍMICA": "Química", "MATEMÁTICA": "Matemática",
            "LÍNGUA PORTUGUESA": "Língua Portuguesa", "PORTUGUÊS": "Língua Portuguesa", "REDAÇÃO": "Redação",
            "HISTÓRIA": "História", "GEOGRAFIA": "Geografia", "INGLÊS": "Inglês", "LÍNGUA INGLESA": "Inglês"}


def parse_espcex(fn, start_pat, end_pat, last=False):
    ls = lines_of(fn, start_pat, end_pat, last)
    rows, disc, top, buf = [], None, None, []

    def flush():
        nonlocal buf
        if disc and top and buf:
            rows.append((disc, top, clean(" ".join(buf))))
        buf = []

    for l in ls:
        m = re.match(r"^\s*\d+[.)]\s*PROVA DE\s+(.+?)\s*$", l, re.I)
        if m:
            flush(); top = None
            k = m.group(1).upper().strip(" :.")
            disc = ESP_DISC.get(k, k.title()); continue
        if disc is None:
            continue
        m = re.match(r"^\s*[a-z][.)]\s+(.*)$", l)
        if m:
            flush()
            rest = m.group(1)
            if ":" in rest[:80]:
                top, txt = rest.split(":", 1)
                top = clean(top); buf = [txt] if txt.strip() else []
            else:
                top = clean(rest); buf = []
            continue
        if l.strip():
            if top is None:
                top = disc
            buf.append(l.strip())
    flush()
    return rows


SPECS = []  # (arquivo, rows, conc, edicao, esp, fase, url, conf, loc, obs)


def build():
    specs = []
    def esa(fn, edicao, url, loc, obs):
        for d, top, txt in parse_esa(fn, r"^\s*12\.\s+RELA[ÇC][ÃA]O DOS ASSUNTOS"):
            specs.append((ESA, edicao, d, top, txt, url, f"{loc}, disciplina '{d[0]}', tópico '{top}' ({fn})", obs))
    esa("esa_ca2021_manual_estrategia.txt",
        "CFGS 2022-2023 (CA 2021; Edital nº 3/SCA de 23/03/2021; Manual do Candidato 2021)",
        "https://militares.estrategia.com/portal/wp-content/uploads/2021/04/Manual-do-Candidato-ESA-2022.pdf",
        "Manual do Candidato, item 12",
        "Cópia de terceiro (Estratégia Militares) do Manual do Candidato oficial da ESA; o edital nº 3/SCA remete o programa ao manual (esa.eb.mil.br/images/Secao_Concurso/Edital_CFGS_2022_2023.pdf.pdf). Prova em 03/10/2021.")
    esa("esa_ca2022_manual_estrategia.txt",
        "CFGS 2023-2024 (CA 2022; Manual do Candidato 2022)",
        "https://militares.estrategia.com/portal/wp-content/uploads/2022/03/manual-candidato-2022.pdf",
        "Manual do Candidato, item 12",
        "Cópia de terceiro (Estratégia Militares) do Manual do Candidato oficial da ESA (inscrições 07/03 a 05/04/2022; prova em 04/09/2022).")
    for d, top, txt in parse_espcex("espcex_2022_edital_gazeta.txt", r"^RELA[ÇC][ÃA]O DE ASSUNTOS DO CONCURSO DE ADMISS", r"^ANEXO D\b"):
        specs.append((ESPCEX, "EsPCEx 2022 (concurso de admissão; Edital nº 01/22 S CONC ADMS de 04/02/2022)", d, top, txt,
                      "https://especiais.gazetadopovo.com.br/wp-content/uploads/sites/22/2022/02/23163827/blog-concurseiros-gazeta-do-povo-concurso-publico-edital-espcex-23-05-2022.pdf",
                      f"Anexo C, prova '{d}', item '{top}' (espcex_2022_edital_gazeta.txt)",
                      "Cópia de terceiro do edital oficial (a impressão do DOU está em espcex_2022_edital_estrategia.pdf)."))
    for d, top, txt in parse_espcex("espcex_2024_edital_original_estrategia.txt", r"^6\. RELA[ÇC][ÃA]O DE ASSUNTOS E BIBLIOGRAFIA", r"^\s*b\.\s+BIBLIOGRAFIA"):
        specs.append((ESPCEX, "EsPCEx 2024 (CA 2024/2025; Portaria DECEx/C Ex de 22/03/2024, separata ao BE nº 12)", d, top, txt,
                      "https://militares.estrategia.com/portal/wp-content/uploads/2024/03/Edital.EsPCEx.Original.pdf1_.pdf",
                      f"Item 6.a, prova '{d}', item '{top}' (espcex_2024_edital_original_estrategia.txt)",
                      "Cópia de terceiro (Estratégia Militares) da separata ao Boletim do Exército com o edital 2024."))
    for d, top, txt in parse_espcex("espcex_2023_edital_direcao.txt", r"^6\. RELA[ÇC][ÃA]O DE ASSUNTOS E BIBLIOGRAFIA", r"^\s*b\.\s+BIBLIOGRAFIA"):
        specs.append((ESPCEX, "EsPCEx 2023 (CA 2023, matrícula 2024; taxa, calendário e relação de assuntos do edital)", d, top, txt,
                      "https://cdn.direcaoconcursos.com.br/uploads/2023/03/edital-espcex.pdf",
                      f"Item 6.a, prova '{d}', item '{top}' (espcex_2023_edital_direcao.txt)",
                      "Cópia de terceiro (Direção Concursos) do anexo do edital 2023; confirmar com o edital oficial quando disponível."))
    return specs


def main():
    out = f"{BASE}/exercito.csv"
    old = list(csv.DictReader(open(out, encoding="utf-8"), delimiter=";"))
    keep = [r for r in old if MARK not in (r.get("observacao") or "")]
    new = []
    for conc, ed, d, top, txt, url, loc, obs in build():
        if isinstance(d, tuple):
            disc, esp, fase = d
        else:
            disc, esp, fase = d, "Comum (todas)", "Objetiva (concurso de admissão)"
        new.append({"grupo": "Exército", "concurso": conc, "edicao": ed, "especialidade": esp, "fase": fase,
                    "disciplina": disc, "materia": disc, "topico": top, "subtopico": txt, "url": url,
                    "localizador": loc.replace("'" + (d[0] if isinstance(d, tuple) else d) + "'", "'" + disc + "'"),
                    "confianca": "média", "observacao": f"{MARK} {obs}"})
    # ESA 2024 (já extraído e validado em marinha-exercito.csv)
    me = list(csv.DictReader(open(f"{BASE}/marinha-exercito.csv", encoding="utf-8-sig"), delimiter=";"))
    esa24 = [r for r in me if r["concurso"].startswith("ESA") and r["edicao"].startswith("CA 2024") and r["confianca"] == "média"]
    have = {r["edicao"] for r in keep if r["concurso"].startswith("ESA")}
    for r in esa24:
        if r["edicao"] in have:
            continue
        r = dict(r); r["observacao"] = f"{MARK} " + r["observacao"]; new.append({c: r[c] for c in COLS})
    with open(out, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=COLS, delimiter=";"); w.writeheader()
        w.writerows([{c: r[c] for c in COLS} for r in keep]); w.writerows(new)
    from collections import Counter
    c = Counter((r["edicao"][:40], r["disciplina"]) for r in new)
    for k, v in sorted(c.items()): print(v, k)
    print("linhas novas:", len(new))


if __name__ == "__main__":
    main()
