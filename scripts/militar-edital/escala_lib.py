"""Reclassificação de tópicos pelo edital (parte C). Só dados locais; o edital (CSV) é a única fonte do caminho.
Decisões determinísticas (vínculo, guardas, verificação) ficam aqui para serem testáveis sem modelo."""
import csv, hashlib, json, os, re, unicodedata

SPEC = os.environ.get('MILITAR_SPEC_DIR', '/Users/joaovictor/OpenBot/Shared/Specs/militar-20261212')
MAX_STATEMENT = 8000

# ---- vínculo exato escola+ano -> (csv, prefixo da edição, especialidade, rótulo) ---------------------------------
# Usado até existir vinculo-prova-edital.csv (Sênior). Só anos com edital aplicável (ano da edição = ano da prova).
def school_of(exam_name, institution=''):
    n = exam_name or ''
    if 'Colégio Naval' in n or ' - CN - ' in n: return 'CN'
    if 'Escola Naval' in n: return 'EN'
    if 'EAMPE' in n or 'Aprendiz' in n: return 'EAM'
    if 'EsPCEx' in n: return 'ESPCEX'
    if n.startswith('ESA - ') or 'Sargentos das Armas' in n: return 'ESA'
    return None

def vinculo(exam_name, exam_year, institution=''):
    """-> dict(csv, edicao, especialidade, escola, criterio) ou None (sem edital aplicável / sem especialidade)."""
    s, y = school_of(exam_name, institution), int(exam_year)
    if s == 'CN' and 2022 <= y <= 2025: return dict(csv='marinha.csv', edicao=f'CPACN {y} ', especialidade='Comum (todas)', escola=s)
    if s == 'EN' and 2022 <= y <= 2025: return dict(csv='marinha.csv', edicao=f'CPAEN {y} ', especialidade='Comum (todas)', escola=s)
    if s == 'EAM' and 2023 <= y <= 2025: return dict(csv='marinha.csv', edicao=f'CPAEAM {y} ', especialidade='Comum (todas)', escola=s)
    if s == 'ESPCEX' and y == 2026: return dict(csv='exercito.csv', edicao='EsPCEx 2026 ', especialidade='Comum (todas)', escola=s)
    # ESA: só área Geral (as especialidades Música/Enfermagem têm programa próprio, sem vínculo por item)
    if s == 'ESA' and y == 2026 and 'Área: Geral' in (exam_name or ''):
        return dict(csv='exercito.csv', edicao='CFGS 2027 ', especialidade='Geral (todas as áreas)', escola=s)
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
    for r in rows:
        if r['edicao'].startswith(v['edicao']) and r['especialidade'] == v['especialidade'] and r['disciplina'].strip() and (r['materia'].strip() or r['topico'].strip()):
            out.setdefault(r['disciplina'], []).append({'registro': r['_registro'], 'texto': line_text(r)})
    return out

def program_key(v): return f"{v['csv']}|{v['edicao'].strip()}|{v['especialidade']}"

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
    if disc == 'FORA_DO_PROGRAMA': return 'abstencao', 'fora do programa', 0
    if disc in ('', 'ABSTER'): return 'abstencao', 'modelo: sem certeza na disciplina', 0
    en = float((raw.get('idioma') or {}).get('en', 0))
    if en >= 0.8 and 'ingl' not in fold(disc): return 'abstencao', 'conflito de idioma', 0
    reg = int(raw.get('registro') or 0)
    if reg == 0: return 'abstencao', 'modelo: sem certeza na linha', 0
    if reg not in catalog_lines: return 'abstencao', 'linha fora do catálogo', 0
    if int(raw.get('registro_b') or 0) != reg: return 'abstencao', 'verificação: seleção instável (ordem invertida)', 0
    v = raw.get('verificacao') or {}
    if v.get('cobra') != 'SIM': return 'abstencao', 'verificação: a questão não cobra a linha', 0
    q = entrada['enunciado'] + ' ' + ' '.join(entrada['alternativas']) + ' ' + (raw.get('habilidade') or '')
    if not cites_program_content(v.get('conteudo_citado', ''), v.get('justificativa', ''), catalog_lines[reg], q):
        return 'abstencao', 'verificação: justificativa não cita o conteúdo cobrado', 0
    return 'analisado', '', reg
