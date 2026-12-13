#!/usr/bin/env python3
"""Rodada 4: programas do exame de escolaridade do ITA (Vestibular 2015–2023) para ita.csv.
Fonte: programaYYYY.pdf do site oficial vestibular.ita.br, lido da cópia do Wayback (editais-oficiais/ie-terceiros/ita/). Confiança alta
(arquivo oficial; o Wayback só preserva a cópia). Idempotente; não duplica edições. Valida disciplinas, campos e contagem."""
import glob, os, re, sys
import rodada4_lib as L
D = os.path.join(L.B, 'editais-oficiais/ie-terceiros/ita')
HDR = L.HDR
SEC = re.compile(r'^(?:(?:I|II|III|IV|V)\s*[–-]\s*)?(FÍSICA|PORTUGUÊS|INGLÊS|MATEMÁTICA|QUÍMICA)\s*$')
DISC = {'FÍSICA': 'Física', 'PORTUGUÊS': 'Língua Portuguesa', 'INGLÊS': 'Inglês', 'MATEMÁTICA': 'Matemática', 'QUÍMICA': 'Química'}
FASE = 'Exame de escolaridade (1ª fase, objetiva/discursiva conforme edital)'
EXTRA = {  # edital/instruções oficiais do mesmo ano, quando existem no Wayback
    2015: 'ita_instrucoes2015_wayback20150329153158.htm', 2016: 'ita_instrucoes2016_wayback20150810232438.htm',
    2017: 'ita_instrucoes2017_wayback20160816073056.htm', 2020: 'ita_edital2020_wayback20190818214809.pdf',
    2021: 'ita_edital2021_wayback20200919114327.pdf', 2023: 'ita_edital2023_wayback20220604014813.pdf'}

def parse(txt):
    page, disc, items = 1, None, []
    for line in txt.splitlines():
        m = re.match(r'^=== PAGINA (\d+) ===$', line)
        if m: page = int(m.group(1)); continue
        s = line.strip()
        if not s: continue
        m = SEC.match(s)
        if m: disc = DISC[m.group(1)]; items.append([disc, None, page, []]); continue
        if disc is None: continue
        n = re.match(r'^(\d{1,2})\s*\.\s*(.*)$', s) if disc in ('Física', 'Matemática', 'Química') else None
        if n: items.append([disc, int(n.group(1)), page, [n.group(2)]])
        elif items: items[-1][3].append(s)
    return items

def rows_for(year):
    pdfs = glob.glob(os.path.join(D, f'ita_programa{year}_wayback*.txt'))
    if not pdfs: return []
    txt = open(pdfs[0], encoding='utf-8').read()
    ts = re.search(r'wayback(\d{14})', pdfs[0]).group(1)
    url = f'http://www.vestibular.ita.br/programa{year}.pdf'
    edicao = f'ITA {year} (vestibular {year}; programa{year}.pdf; edital ITA {year})'
    out = []
    for disc, n, page, parts in parse(txt):
        body = re.sub(r'\s+', ' ', ' '.join(parts)).strip()
        if not body: continue  # cabeçalho de seção sem texto
        if n is None and disc in ('Física', 'Matemática', 'Química'): continue  # parágrafo introdutório da seção numerada
        item = n if n is not None else disc
        topico = f'{n}. {body[:60]}' if n is not None else disc
        out.append(['Instituto Tecnológico de Aeronáutica (ITA)', 'ITA - Exame de escolaridade / vestibular', edicao, 'Comum (todas)', FASE,
                    disc, disc, topico, body, url,
                    f"Programa ITA {year} (programa{year}.pdf), disciplina '{disc}', item {item}, pág. {page} do PDF", 'alta',
                    f'Fonte oficial (vestibular.ita.br): programa do exame de escolaridade, título "Vestibular {year}". Lido da cópia do Wayback ({ts}) salva em '
                    f'editais-oficiais/ie-terceiros/ita/. Edital/instruções do mesmo ano: {EXTRA.get(year, "não localizado no Wayback")}. Rodada 4.'])
    return out

def main():
    new = []
    import csv
    present = {r[2] for r in L.read('ita.csv')[1:]}
    for y in range(2015, 2024):
        if any(e.startswith(f'ITA {y} (') for e in present):  # edição já no catálogo (ex.: ITA 2022 pelo edital): não duplica
            print('já presente, pulado:', y); continue
        new += rows_for(y)
    info = L.validate(new, ['Física', 'Língua Portuguesa', 'Inglês', 'Matemática', 'Química'], 40)
    n, skipped = L.append_new('ita.csv', new)
    print('linhas por edição:', info); print('adicionadas:', n, 'edições já presentes (puladas):', skipped)

if __name__ == '__main__':
    main()
