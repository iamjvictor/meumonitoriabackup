#!/usr/bin/env python3
"""Rodada 4 – Exército: programa de EsPCEx 2020/2021 e ESA CA 2023 (cópias Wayback dos arquivos oficiais).
Idempotente: não duplica edições já presentes em exercito.csv. Valida por script."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_programas_exercito as B
import rodada4_lib as L
B.T = f"{B.BASE}/editais-oficiais/ie-terceiros/exercito/"
MARK = "[rodada4]"
B.ESA_DISC.update({"HISTÓRIA DO BRASIL": ("História do Brasil", "Geral (todas as áreas)", "Exame intelectual"),
                   "GEOGRAFIA DO BRASIL": ("Geografia do Brasil", "Geral (todas as áreas)", "Exame intelectual")})

DOUNOISE = re.compile(r"(Este documento pode ser verificado no endereço eletrônico\s*)?http://www\.in\.gov\.br/autenticidade\.html,? pelo código \d+|Documento assinado digitalmente conforme MP nº 2\.200-2 de 24/08/2001,?|que institui a Infraestrutura de Chaves Públicas Brasileira ?- ?ICP-Brasil\.?")
def cl(x): return re.sub(r"\s+", " ", DOUNOISE.sub("", x)).strip()

def mk(conc, ed, esp, fase, disc, top, txt, url, loc, obs):
    return {"grupo": "Exército", "concurso": conc, "edicao": ed, "especialidade": esp, "fase": fase, "disciplina": disc,
            "materia": disc, "topico": cl(top), "subtopico": cl(txt) or cl(top), "url": url, "localizador": loc, "confianca": "alta",
            "observacao": f"{MARK} {obs}"}

def espcex(year, fn, ed, url, ts, edital, dou=False):
    if dou:
        t0 = open(B.T + fn, encoding="utf-8").read()
        t0 = re.sub(r"(?<=\S)(?=\d\. PROVA DE )", "\n", t0)
        t0 = re.sub(r"(?<=\.)(?=[b-h]\. [A-ZÁÉÍÓÚÂ][\wçãéíóúêõ ]{2,40}:)", "\n", t0)
        t0 = "\n".join(l for l in t0.splitlines() if not re.match(r"^(ISSN 1677|Nº \d+, |Seção 3$|=== PAGINA|\d{10,}$|Este documento pode|Documento assinado)", l.strip()))
        open(B.T + ".tmp_r4_src.txt", "w", encoding="utf-8").write(t0)
        try:
            ls = B.lines_of(".tmp_r4_src.txt", r"^RELA[ÇC][ÃA]O DE ASSUNTOS DO CONCURSO DE ADMISS", r"^ANEXO D\b")
        finally:
            os.remove(B.T + ".tmp_r4_src.txt")
    else:
        ls = B.lines_of(fn, r"^RELA[ÇC][ÃA]O DE ASSUNTOS DO CONCURSO DE ADMISS", r"^ANEXO D\b")
    # o texto de Inglês (2020) vem na mesma linha do título: separa
    ls2 = []
    for l in ls:
        m = re.match(r"^(\s*\d+\.\s*PROVA DE\s+(?:INGLÊS|PORTUGUÊS|REDAÇÃO)):\s+(\S.*)$", l)
        ls2 += [m.group(1) + ":", m.group(2)] if m else [l]
    tmp = f"{B.T}.tmp_r4.txt"; open(tmp, "w", encoding="utf-8").write("X\n" + "\n".join(ls2) + "\nEND\n")
    B_lines = B.lines_of
    B.lines_of = lambda *a, **k: ls2
    try:
        rows = B.parse_espcex(fn, "", "")
    finally:
        B.lines_of = B_lines; os.remove(tmp)
    out = []
    for d, top, txt in rows:
        out.append(mk(B.ESPCEX, ed, "Comum (todas)", "Objetiva (concurso de admissão)", d, top, txt, url,
                      f"Anexo C (Relação de assuntos do concurso de admissão), prova '{d}', item '{top}' ({fn})",
                      (f"Cópia de terceiro (Direção Concursos) da impressão do DOU ({edital}); o DOU (in.gov.br) responde 403 e não foi contornado; o portal espcex.eb.mil.br não mantém o edital antigo." if dou else
                       f"Cópia arquivada (Wayback {ts}) do edital oficial publicado em espcex.eb.mil.br ({edital}); texto idêntico ao arquivo original.")))
        if dou: out[-1]["confianca"] = "média"
    return out

def esa23():
    fn = "esa_ca2023_manual_wayback20230523185201.txt"
    ls = B.lines_of(fn, r"^RELAÇÃO DOS ASSUNTOS DO EXAME INTELECTUAL E DO\s*$", r"^a\.\s+ORIENTA[ÇC][ÃA]O PARA ENVIO DE PEDIDO DE REVIS", last=False)
    orig = B.lines_of
    B.lines_of = lambda *a, **k: ls
    try:
        rows = B.parse_esa(fn, "")
    finally:
        B.lines_of = orig
    ed = "CFGS 2024-2025 (CA 2023; Edital nº 03/SCA de 10/03/2023; Manual do Candidato 2023)"
    url = "https://esa.eb.mil.br/images/MANUAL_2023_-_10_MAR_23_SITE_DA_ESA.pdf"
    out = []
    for (disc, esp, fase), top, txt in rows:
        out.append(mk(B.ESA, ed, esp, fase, disc, top, txt, url,
                      f"Manual do Candidato 2023, 'Relação dos assuntos do exame intelectual', disciplina '{disc}', tópico '{top}' ({fn})",
                      "Cópia arquivada (Wayback 20230523185201) do Manual do Candidato oficial publicado em esa.eb.mil.br; edital 03/SCA em esa_ca2023_edital_wayback20230523190136.pdf."))
    return out


def esa_gz(fn, start_re, end_re, ed, url, loc_what, obs):
    t0 = open(B.T + fn, encoding="utf-8").read()
    t0 = re.sub(r"(?<=[A-Za-zÀ-ú\.])(?=[a-h]\. (?:MATEMÁTICA|PORTUGUÊS|HISTÓRIA DO BRASIL|GEOGRAFIA DO BRASIL|HISTÓRIA E GEOGRAFIA DO BRASIL|INGLÊS|TEORIA MUSICAL|TÉCNICO EM ENFERMAGEM|PROGRAMA DO EXAME)\b)", "\n", t0)
    L0 = t0.splitlines()
    s0 = [i for i, l in enumerate(L0) if re.search(start_re, l) and "...." not in l][-1] if "2020" in fn else \
         [i for i, l in enumerate(L0) if re.search(start_re, l) and "...." not in l][0]
    e0 = next((i for i in range(s0 + 1, len(L0)) if end_re and re.search(end_re, L0[i]) and "...." not in L0[i]), len(L0))
    noise = re.compile(r"^(www\.in\.gov\.br/|\d\d/\d\d/\d{4} EDITAL Nº|=== PAGINA|\s*\d+\s*$|ESCOLA DE SARGENTOS DAS ARMAS|\s*￼|ISSN 1677|Nº \d+, (segunda|terça|quarta|quinta|sexta)|Seção 3$|Este documento pode|http://www\.in\.gov|Documento assinado|que institui a Infra|\d{10,}$)")
    ls = [l for l in L0[s0 + 1:e0] if not noise.match(l)]
    orig = B.lines_of
    B.lines_of = lambda *a, **k: ls
    try:
        rows = B.parse_esa(fn, "")
    finally:
        B.lines_of = orig
    out = []
    for (disc, esp, fase), top, txt in rows:
        r = mk(B.ESA, ed, esp, fase, disc, top, txt, url,
               f"{loc_what}, disciplina '{disc}', tópico '{top}' ({fn})", obs)
        r["confianca"] = "média"
        out.append(r)
    return out

def main():
    new = []
    new += espcex(2020, "espcex_2020_edital_wayback20200512052308.txt",
                  "EsPCEx 2020 (concurso de admissão; Edital nº 02/20 S CONC ADMS de 23/04/2020)",
                  "http://www.espcex.eb.mil.br/downloads/Edital%20EsPCEx%202020%20-%20internet.pdf", "20200512052308", "Edital nº 02/20 S CONC ADMS")
    new += espcex(2021, "espcex_2021_edital_wayback20210517120043.txt",
                  "EsPCEx 2021 (concurso de admissão; Edital nº 02/21 S CONC ADMS de 29/04/2021)",
                  "http://www.espcex.eb.mil.br/downloads/Edital_EsPCEx2021-2022.pdf", "20210517120043", "Edital nº 02/21 S CONC ADMS")
    new += espcex(2025, "espcex_2025_edital_dou_direcao.txt",
                  "EsPCEx 2025 (concurso de admissão; Edital nº 1/25 S CONC ADMS de 19/03/2025)",
                  "https://cdn.direcaoconcursos.com.br/uploads/2025/03/edital-EsPCEx.pdf", "", "Edital nº 1/25 S CONC ADMS, DOU 20/03/2025", dou=True)
    new += esa23()
    new += esa_gz("esa_ca2019_manual_gazeta.txt", r"^12\.\s+RELA[ÇC][ÃA]O DOS ASSUNTOS", r"^13\.\s+ORIENTA",
                  "CFGS 2020-2021 (CA 2019; Manual do Candidato 2019; edital DOU 19/02/2019)",
                  "https://especiais.gazetadopovo.com.br/wp-content/uploads/sites/22/2019/02/27001058/blog-concurseiros-gazeta-do-povo-edital-concurso-publico-exercito-esa-2019.pdf",
                  "Manual do Candidato 2019, item 12 (Relação dos assuntos do exame intelectual e do EHM)",
                  "Cópia de terceiro (Gazeta do Povo) do Manual do Candidato oficial da ESA, CA 2019 (inscrições 20/02 a 20/03/2019; prova 04/08/2019). O DOU (in.gov.br) responde 403 e não foi contornado; confirmar com o original quando disponível.")
    new += esa_gz("esa_ca2025_edital3_dou_direcao.txt", r"^7\.\s+RELA[ÇC][ÃA]O DOS ASSUNTOS DO EXAME INTELECTUAL", None,
                  "CFGS 2026-2027 (CA 2025; Edital nº 3/SCA de 28/03/2025; matrícula em 2026)",
                  "https://cdn.direcaoconcursos.com.br/uploads/2025/03/edital-ESA.pdf",
                  "Edital nº 3/SCA de 28/03/2025, item 7 (Relação dos assuntos do exame intelectual)",
                  "Cópia de terceiro (Direção Concursos) da impressão do DOU de 31/03/2025 (Seção 3) do edital nº 3/SCA; o DOU (in.gov.br) responde 403 e não foi contornado. Arquivo cortado após a bibliografia de Técnico em Enfermagem.")
    new += esa_gz("esa_ca2020_edital_dou_gazeta.txt", r"^7\.\s+RELA[ÇC][ÃA]O DOS ASSUNTOS DO EXAME INTELECTUAL", None,
                  "CFGS 2021-2022 (CA 2020; Edital nº 2/SCA de 18/02/2020; DOU 19/02/2020)",
                  "https://especiais.gazetadopovo.com.br/wp-content/uploads/sites/22/2020/02/27083536/blog-concurseiros-gazeta-do-povo-concurso-publico-edital-esa-exercito-18-03-2020.pdf",
                  "Edital nº 2/SCA de 18/02/2020, item 7 (Relação dos assuntos do exame intelectual)",
                  "Cópia de terceiro (Gazeta do Povo) da impressão do DOU (Seção 3, 19/02/2020) do edital nº 2/SCA; o DOU (in.gov.br) responde 403 e não foi contornado. A cópia do Manual do Candidato 2020 no Wayback (esa.eb.mil.br/images/Secao_Concurso/manual_CA-2020.pdf) está truncada em 1 MiB e não abre.")
    from collections import Counter
    c = Counter((r["edicao"][:30], r["disciplina"]) for r in new)
    for k, v in sorted(c.items()): print(v, k)
    exp_esp = {"Física", "Química", "Geografia", "História", "Inglês", "Matemática", "Português", "Redação"}
    for y in ("EsPCEx 2020", "EsPCEx 2021"):
        sub = [r for r in new if r["edicao"].startswith(y)]
        print(y, len(sub), sorted({r["disciplina"] for r in sub}))
    sub = [r for r in new if r["edicao"].startswith("CFGS 2024")]
    print("ESA23", len(sub), sorted({r["disciplina"] for r in sub}))
    newl = [[r[k] for k in L.HDR] for r in new]
    L.validate([r for r in newl if r[2].startswith("EsPCEx")], {"Física", "Química", "Geografia", "História", "Inglês", "Matemática", "Língua Portuguesa", "Redação"}, 55)
    L.validate([r for r in newl if r[2].startswith("CFGS 2024")], {"Matemática", "Português", "História do Brasil", "Geografia do Brasil", "Inglês"}, 60)
    L.validate([r for r in newl if r[2].startswith("CFGS 2020") or r[2].startswith("CFGS 2021")], {"Matemática", "Português", "Inglês", "Teoria Musical", "Técnico em Enfermagem", "História e Geografia do Brasil"}, 45)
    if "--dry" in sys.argv: return
    print("adicionadas:", L.append_new("exercito.csv", newl))

if __name__ == "__main__":
    main()
