"""Reclassificação de tópicos pelo edital (parte C). Só dados locais; o edital (CSV) é a única fonte do caminho.
Decisões determinísticas (vínculo, guardas, verificação) ficam aqui para serem testáveis sem modelo."""
import csv, hashlib, json, os, re, unicodedata

SPEC = os.environ.get('MILITAR_SPEC_DIR', '/Users/joaovictor/OpenBot/Shared/Specs/militar-20261212')
MAX_STATEMENT = 8000
# Idioma (NLLanguageRecognizer, prob. de inglês no texto da questão): >= LANG_FORCE_EN => disciplina Inglês (regra, se o edital tiver Inglês);
# entre LANG_MIXED e LANG_FORCE_EN => idioma misto => abstém. Abaixo => decide o modelo.
LANG_FORCE_EN, LANG_MIXED = 0.95, 0.3

# ---- vínculo prova->edital: ÚNICA fonte = vinculo-questao-edital.csv (Sênior, PR #38). Só estado "vinculado" entra. ----
def _latest_vinculo():
    import glob
    c = [(int(m.group(1)), p) for p in glob.glob(os.path.join(SPEC, 'vinculo-edital-v*', 'vinculo-questao-edital.csv')) if (m := re.search(r'vinculo-edital-v(\d+)', p))]
    return max(c, key=lambda t: (t[0], os.path.basename(os.path.dirname(t[1]))))[1] if c else os.path.join(SPEC, 'vinculo-edital-v5', 'vinculo-questao-edital.csv')  # v8 do Sênior assume sozinha quando existir
VINCULO_CSV = os.environ.get('MILITAR_VINCULO_CSV') or _latest_vinculo()

def load_vinculo(path=None):
    with open(path or VINCULO_CSV, encoding='utf-8-sig', newline='') as f:
        return {r['id']: r for r in csv.DictReader(f, delimiter=';')}

_EDIT_CACHE = {}
def _edicoes(csv_name):
    """{(edicao, especialidade)} com linhas reais (sem LACUNA DOCUMENTAL) de um CSV de edital; lido uma vez."""
    if csv_name not in _EDIT_CACHE:
        try: rows = read_csv(csv_name)
        except FileNotFoundError: rows = []
        _EDIT_CACHE[csv_name] = {(r['edicao'], r['especialidade']) for r in rows if r['disciplina'].strip() and not r['disciplina'].startswith('LACUNA')}
    return _EDIT_CACHE[csv_name]

def _first(csvs, prefixes, esps, **extra):
    """Primeiro (csv, prefixo, especialidade) que existe de verdade nos CSVs de edital; senão None (sem inventar programa)."""
    for c in csvs:
        for p in prefixes:
            for e in esps:
                if (p, e) in {(ed[:len(p)], es) for ed, es in _edicoes(c)}: return dict(csv=c, edicao=p, especialidade=e, **extra)
    return None

_MARINHA = re.compile(r'^(CPACN|CPAEN|CPAEAM) (\d{4})$')
_EFOMM = re.compile(r'^PS EFOMM (\d{4})$')
_ESPCEX = re.compile(r'^CA EsPCEx (\d{4})/(\d{2})$')
_IME = re.compile(r'^CA CFG IME (\d{4})/(\d{2})$')
_CA_ESA = re.compile(r'^CA (\d{4}) \(CFGS (\d{4})\)$')
_CFN = re.compile(r'^(C-FSD-FN|C-FSG-MU-CFN) (\d{4})$')
_CPCAR = re.compile(r'^CPCAR (\d{4})$')
def program_for(row):
    """Programa pelo mapeamento original; se não houver, pelas edições da rodada 4 (proxy_lib.programa_real: mesmos rótulos das famílias)."""
    v = _program_for_base(row)
    if v: return v
    import proxy_lib
    return proxy_lib.programa_real(row)

def _program_for_base(row):
    """Linha do vínculo -> seletor do programa nos CSVs de edital, ou None (estado != vinculado, ou edição sem catálogo: nunca inventa).
    A edição do vínculo (convenção do Sênior) é ligada ao título do CSV; o ano de aplicação/ingresso pode diferir do ano do título."""
    if row.get('estado') != 'vinculado': return None
    ed, esc, esp = row['edicao_edital'], row['escola'], row.get('especialidade', '')
    base = dict(escola=esc, edicao_edital=ed)
    m = _MARINHA.match(ed)
    if m:
        best = None
        for c in ('marinha.csv', 'marinha-exercito.csv'):  # CPACN 2024/2025: marinha.csv sem Português/Inglês; vale a fonte com mais disciplinas (empate: marinha.csv)
            p = _first([c], [f'{ed} '], ['Comum (todas)'])
            if p:
                n = len(build_program(read_csv(c), p))
                if best is None or n > best[0]: best = (n, p)
        return dict(best[1], **base) if best else None
    m = _EFOMM.match(ed)
    if m:
        p = _first(['marinha-exercito.csv', 'marinha.csv'], [f'PS EFOMM/{m.group(1)}', f'PS EFOMM {m.group(1)} '], ['Comum (Náutica e Máquinas)', 'Comum (todas)'])
        return dict(p, **base) if p else None
    m = _CFN.match(ed)
    if m:
        pre = 'C-FSD-FN Turmas I e II/' if m.group(1) == 'C-FSD-FN' else 'C-FSG-MU-CFN '
        p = _first(['marinha-exercito.csv'], [f'{pre}{m.group(2)}'], ['Soldado Fuzileiro Naval', 'Música (Sargento Músico)'])
        return dict(p, **base) if p else None
    if ed == 'CA EsPCEx 2026/27':
        p = _first(['exercito.csv', 'marinha-exercito.csv'], ['EsPCEx 2026 ', 'CA EsPCEx 2026/2027'], ['Comum (todas)', 'Comum (Linha de Ensino Militar Bélico)'])
        return dict(p, **base) if p else None
    m = _ESPCEX.match(ed)
    if m:
        p = _first(['exercito.csv'], [f'EsPCEx {m.group(1)} '], ['Comum (todas)'])
        return dict(p, **base) if p else None
    m = _IME.match(ed)
    if m:
        p = _first(['marinha-exercito.csv'], [f'CA CFG {m.group(1)}/{int(m.group(1)) + 1}'], ['Comum (CFG/Ativa e CFG/Reserva)'])
        return dict(p, **base) if p else None
    m = _CA_ESA.match(ed)
    if m and esp == 'Geral':  # Músico/Saúde têm programa próprio (não coberto nesta fase)
        a, b = m.group(1), m.group(2)
        pres = {'2021': ['CFGS 2022-2023 (CA 2021'], '2022': ['CFGS 2023-2024 (CA 2022'], '2024': ['CA 2024 / Matrícula CFGS 2025-2026'], '2026': ['CFGS 2027 ', 'CA 2026 / Matrícula CFGS 2027-2028']}.get(a, [])
        p = _first(['exercito.csv', 'marinha-exercito.csv'], pres, ['Geral (todas as áreas)', 'Comum às áreas Geral/Aviação, Música e Saúde (Art. 40, V - parte comum)'] + sorted({e for c in ('exercito.csv', 'marinha-exercito.csv') for _, e in _edicoes(c) if e.startswith('Comum às áreas')}))
        return dict(p, **base) if p else None
    m = _CPCAR.match(ed)
    if m:
        p = _first(['aeronautica.csv'], [f'IE/EA CPCAR {m.group(1)}', f'CPCAR {m.group(1)} '], ['Cadetes do Ar (CPCAR)', 'Comum (todas)'])
        if p: return dict(p, **base)
    if ed == 'CFOAV 2023':
        p = _first(['aeronautica.csv'], ['CFOAV 2023'], ['Comum (todas)'])
        return dict(p, **base) if p else None
    p = _aeronautica(row)
    if p: return p
    return None

def _esp_key(name):
    return fold(re.split(r'\s[–-]\s', name or '')[0]).strip()

def _is_bct(esp):
    f = fold(esp)
    return 'bct' in f or 'controle de trafego' in f

_CFS_ING = {'basico': 'nivel basico', 'bct': 'nivel intermediario'}
_CFS = re.compile(r'^CFS (\d)/(\d{4})$')
_EAGS = re.compile(r'^EAGS (\d{4})$')
_ITA = re.compile(r'^ITA (\d{4})$')
def _aeronautica(row):
    """EEAR/EPCAR/ITA (aeronautica.csv, ita.csv). EAGS: Comum + especialidade da prova ("Específica: <esp>"); CFS: comum a todas.
    Edição sem catálogo => None (fica não processada, nunca inventa programa)."""
    ed, esp = row['edicao_edital'], row.get('especialidade', '')
    if row['escola'] == 'EPCAR' and _CFS.match(ed): return None  # EPCAR ligada a edital de CFS (EEAR): edital de outra escola; sem programa até o vínculo corrigir
    if _EAGS.match(ed): return dict(csv='aeronautica.csv', edicao=ed, especialidade='Comum (todas)', escola=row['escola'], edicao_edital=ed, esp_prova=esp)
    m = _CFS.match(ed)
    if m:
        bct = _is_bct(esp)
        return dict(csv='aeronautica.csv', edicao=f'IE/EA CFS {m.group(1)}/{m.group(2)}', especialidade='Sargento (CFS): comum a todas as especialidades', escola=row['escola'], edicao_edital=ed, ingles_nivel='bct' if bct else 'basico')
    if _ITA.match(ed):
        v = dict(csv='ita.csv', edicao=ed, especialidade='Comum (todas)', escola=row['escola'], edicao_edital=ed)
        return v if build_program(read_csv('ita.csv'), v) else None  # ITA 2020/2021: sem linhas de programa => não processada (edição sem programa)
    return None

def hkey(s): return hashlib.sha256(('escala-edital|' + s).encode()).hexdigest()

def read_csv(name):
    with open(os.path.join(SPEC, name), encoding='utf-8-sig', newline='') as f:
        rows = list(csv.DictReader(f, delimiter=';'))
    for i, r in enumerate(rows): r['_registro'] = i + 2  # registro N do arquivo (cabeçalho = 1)
    return rows

def line_text(r):
    return ' | '.join(x for x in (r['disciplina'], r['materia'], r['topico'], r['subtopico']) if x.strip())

def build_program(rows, v):
    """Catálogo restrito ao edital: {disciplina: [{registro, texto}]}, só linhas com caminho preenchido."""
    out = {}
    esp = v.get('esp_prova')
    for r in rows:
        if not (r['edicao'].startswith(v['edicao']) and r['disciplina'].strip() and (r['materia'].strip() or r['topico'].strip())): continue
        if r['especialidade'] == v['especialidade']: disc = r['disciplina']
        elif esp and r['disciplina'] == 'Conhecimentos Especializados' and _esp_key(r['especialidade']) == _esp_key(esp): disc = f'Específica: {esp}'
        elif v.get('ingles_nivel') and r['especialidade'].startswith('Sargento (CFS): Língua Inglesa') and _CFS_ING[v['ingles_nivel']] in fold(r['especialidade']): disc = r['disciplina']
        else: continue
        out.setdefault(disc, []).append({'registro': r['_registro'], 'texto': line_text(r)})
    return out

def program_key(v):
    k = f"{v['csv']}|{v['edicao'].strip()}|{v['especialidade']}"
    if v.get('ingles_nivel') == 'bct': k += '|ingles-bct'
    return k + f"|{v['esp_prova']}" if v.get('esp_prova') else k

# ---- guardas e verificação (determinísticas) ---------------------------------------------------------------------
STOP = {'questao', 'texto', 'enunciado', 'conteudo', 'programa', 'edital', 'tema', 'assunto', 'sobre', 'quando', 'entre', 'esta', 'este',
        'essa', 'esse', 'cobra', 'cobrado', 'pede', 'pedido', 'item', 'linha', 'alternativa', 'alternativas', 'resposta', 'correta', 'opcao',
        'para', 'como', 'qual', 'quais', 'deve', 'pode', 'ser', 'com', 'dos', 'das', 'uma', 'por', 'que', 'nos', 'nas', 'aos', 'the', 'and'}

def fold(s): return unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower()

def stems(s):
    out = set()
    for w in re.findall(r'[a-z0-9]+', fold(s)):
        if len(w) >= 4 and w not in STOP: out.add(w[:5])
    return out

def cites_program_content(conteudo, justificativa, texto_linha, texto_questao):
    """A justificativa só vale se (a) o conteúdo citado aparece na questão e (b) ele ou a justificativa coincidem com a linha do programa."""
    cited = stems(conteudo)
    if len(fold(conteudo).strip()) < 4 or not cited: return False
    if not (cited & stems(texto_questao)): return False
    return bool((cited | stems(justificativa)) & stems(texto_linha))

def decide(raw, entrada, catalog_lines):
    """raw: saída bruta do classificador (por questão). entrada: item enviado. catalog_lines: {registro: texto}.
    -> (estado, motivo, registro)."""
    if raw.get('motivo_pre'): return 'abstencao', raw['motivo_pre'], 0
    if raw.get('erro'): return 'abstencao', 'erro do modelo', 0
    disc = raw.get('disciplina') or ''
    if disc in ('', 'ABSTER'): return 'abstencao', 'modelo: sem certeza na disciplina', 0
    en = float((raw.get('idioma') or {}).get('en', 0))
    if LANG_MIXED <= en < LANG_FORCE_EN: return 'abstencao', 'idioma misto', 0
    if en >= LANG_FORCE_EN and 'ingl' not in fold(disc): return 'abstencao', 'conflito de idioma', 0
    if raw.get('disciplina_origem') == 'regra_idioma' and en < LANG_FORCE_EN: return 'abstencao', 'conflito de idioma', 0
    reg = int(raw.get('registro') or 0)
    if reg == 0:
        if int(raw.get('registro_b') or 0) == 0: return 'abstencao', 'fora do programa: nenhuma linha cobre o conteúdo (duas ordens)', 0
        return 'abstencao', 'verificação: seleção instável (ordem invertida)', 0
    if reg not in catalog_lines: return 'abstencao', 'linha fora do catálogo', 0
    if int(raw.get('registro_b') or 0) != reg: return 'abstencao', 'verificação: seleção instável (ordem invertida)', 0
    v = raw.get('verificacao') or {}
    if v.get('cobra') != 'SIM': return 'abstencao', 'verificação: a questão não cobra a linha', 0
    q = entrada['enunciado'] + ' ' + ' '.join(entrada['alternativas']) + ' ' + (raw.get('habilidade') or '')
    if not cites_program_content(v.get('conteudo_citado', ''), v.get('justificativa', ''), catalog_lines[reg], q):
        return 'abstencao', 'verificação: justificativa não cita o conteúdo cobrado', 0
    return 'analisado', '', reg

def verificar_catalogo(catalog, csv_rows):
    """Guarda anti-defasagem: o texto de cada linha do catálogo tem de ser igual ao da linha (registro) do CSV ATUAL do edital.
    csv_rows: {arquivo: linhas de read_csv}. Devolve lista de divergências (vazia = catálogo coerente com os CSVs)."""
    bad = []
    for key, discs in catalog.items():
        f = key.split('|')[0]
        for disc, lines in discs.items():
            for x in lines:
                rows = csv_rows[f]; i = x['registro'] - 2
                if i >= len(rows) or line_text(rows[i]) != x['texto']: bad.append((key, x['registro']))
    return bad

def linha_chave(r):
    """Chave estável da linha do edital (independe do número do registro): edição + disciplina + matéria + tópico + hash do subtópico."""
    return '|'.join([r['edicao'].strip(), r['disciplina'], r['materia'], r['topico'], hashlib.sha256(r['subtopico'].encode()).hexdigest()[:8]])
