"""Híbrido v5 (parte C): fonte (a) linha do modelo estável nas duas ordens; (b) classificação atual do banco e (c) assuntos do QConcursos,
ambas mapeadas à linha do edital por regra textual normalizada, DETERMINÍSTICA e sem modelo. Só dados locais."""
import re
from escala_lib import fold, stems, LANG_MIXED, LANG_FORCE_EN

# stems genéricos que não identificam um assunto (nomes de disciplina e rótulos vazios)
GENERIC = {'lingu', 'portu', 'ingle', 'outro', 'geral', 'verbs', 'nouns', 'texto', 'gener', 'basic', 'conce', 'nocoe'}
MAX_TIES = 3  # mais de 3 linhas empatadas = mapeamento ambíguo => sem mapeamento
COMUNS = ('portugues', 'ingles', 'matematica', 'fisica', 'quimica', 'historia', 'geografia', 'redacao')
ALIAS = {'lingua portuguesa': 'portugues', 'lingua inglesa': 'ingles', 'lingua ingles': 'ingles'}

def disc_key(name):
    k = fold(name).strip()
    return ALIAS.get(k, k)

def disc_match(a, b):
    """Disciplina do banco/QC compatível com a do edital: igualdade após alias, ou uma é prefixo da outra (História / História do Brasil)."""
    a, b = disc_key(a), disc_key(b)
    if b.startswith('especifica'):  # EAGS: "Específica: <especialidade>" recebe qualquer matéria de banco que não seja das comuns
        return not any(a.startswith(x) for x in COMUNS)
    return bool(a and b and (a == b or a.startswith(b) or b.startswith(a)))

def specific_stems(segment):
    return {s for s in stems(segment) if s not in GENERIC}

def map_terms(term_sets, discipline, program_lines):
    """term_sets: lista de conjuntos de stems (alternativas equivalentes). program_lines: [{'registro','texto','disciplina'}].
    -> conjunto (ordenado) de registros: linhas da disciplina cujo texto cobre TODOS os stems de alguma alternativa; empates > MAX_TIES => vazio."""
    best = []
    for terms in term_sets:
        if not terms: continue
        hits = [l['registro'] for l in program_lines if disc_match(discipline, l['disciplina']) and terms <= stems(l['texto'])]
        if hits and (not best or len(hits) < len(best)): best = hits  # alternativa mais específica (menos linhas)
    return sorted(best) if 0 < len(best) <= MAX_TIES else []

def banco_terms(label):
    """'Física > Mecânica > Dinâmica' -> ('Física', [stems de 'Dinâmica']); 'Verbos | Verbs' -> alternativas por '|'. Só a disciplina => sem termos."""
    parts = [p.strip() for p in (label or '').split('>') if p.strip()]
    if len(parts) < 2: return (parts[0] if parts else ''), []
    return parts[0], [specific_stems(alt) for alt in parts[-1].split('|') if alt.strip()]

def qc_terms(assuntos):
    """Assuntos do QC 'Sintaxe | Termos essenciais da oração: Sujeito e Predicado' -> stems do item mais específico (o último)."""
    items = [i.strip(' ,') for i in (assuntos or '').split('|') if i.strip(' ,')]
    return [specific_stems(items[-1])] if items else []

def map_banco(label, program_lines):
    disc, terms = banco_terms(label)
    return map_terms(terms, disc, program_lines)

def map_qc(materia_qc, assuntos, program_lines):
    return map_terms(qc_terms(assuntos), materia_qc, program_lines)

def concordancia(a, b_set, c_set):
    """a = registro estável do modelo (ou 0). -> 'a+b' | 'a+c' | 'a+b+c' | 'nenhuma'."""
    if not a: return 'nenhuma'
    ab, ac = a in b_set, a in c_set
    return 'a+b+c' if ab and ac else 'a+b' if ab else 'a+c' if ac else 'nenhuma'

def decidir(raw, a, b_set, c_set, conf=''):
    """-> (decisao, motivo). a: registro estável do modelo nas duas ordens (0 se não há); raw: saída bruta do classificador.
    Pré-guardas (imagem, idioma) valem antes de qualquer fonte; (c) nunca aceita sozinha; 'fora do programa' NÃO é mais decisão (QA 2: 75/75 indevidos): vai para revisao_humana."""
    mp = raw.get('motivo_pre') or ''
    if mp == 'imagem': return 'imagem', 'questão com imagem'
    if mp == 'idioma misto': return 'idioma_misto', 'idioma misto'
    if mp: return 'revisao_humana', mp
    if raw.get('erro'): return 'revisao_humana', 'erro do modelo'
    disc = raw.get('disciplina') or ''
    if disc in ('', 'ABSTER'): return 'revisao_humana', 'modelo sem certeza na disciplina'
    idioma = raw.get('idioma') or {}
    en = float(idioma.get('en', 0)) if isinstance(idioma, dict) else 0.0
    if LANG_MIXED <= en < LANG_FORCE_EN: return 'idioma_misto', 'idioma misto'
    if (en >= LANG_FORCE_EN and 'ingl' not in fold(disc)) or (raw.get('disciplina_origem') == 'regra_idioma' and en < LANG_FORCE_EN):
        return 'idioma_misto', 'conflito de idioma'
    if a:
        c = concordancia(a, b_set, c_set)
        if c == 'a+c':  # QA 2 v8: a+c erra 9,2% (a+b 2,5%); média 10,6% (alta 2,3%); EsPCEx 3/3 erros = QC com 2 linhas + confiança média
            if len(c_set) > 1: return 'revisao_humana', 'QC com várias linhas'  # sem desempate automático
            if fold(conf).strip() != 'alta': return 'revisao_humana', 'a+c exige confiança alta da linha do edital'
        if c != 'nenhuma': return 'aceito', f'modelo estável coincide com {c[2:]}'
        return 'revisao_humana', 'modelo estável sem concordância com banco/QC'
    reg, regb = int(raw.get('registro') or 0), int(raw.get('registro_b') or 0)
    if reg == 0 and regb == 0 and not b_set and not c_set:
        return 'revisao_humana', 'sem linha do modelo nas duas ordens e banco/QC sem mapeamento (não é decisão de fora do programa)'
    return 'revisao_humana', 'seleção instável' if (reg or regb) else 'sem linha do modelo; banco/QC mapeiam'
