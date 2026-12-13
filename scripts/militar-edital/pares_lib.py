"""v6: revisão por PAR DE TÓPICO. Par = escola/família + disciplina do edital + tópico do banco (mais específico) + assunto do QC.
Linha do edital identificada pelo TEXTO normalizado (o registro muda de edição para edição). Sem modelo aqui; tudo determinístico."""
import collections, re
from escala_lib import fold
THRESH, MIN_N = 0.80, 5

def familia(edicao_edital):
    m = re.match(r'[A-Za-z\-]+', edicao_edital or ''); return m.group(0) if m else ''

def topico_banco(label):
    """Segmento mais específico do rótulo do banco; só disciplina (sem '>') => '' (genérico, não forma par útil)."""
    parts = [p.strip() for p in (label or '').split('>') if p.strip()]
    return fold(parts[-1]) if len(parts) > 1 else ''

def assunto_qc(assuntos):
    items = [i.strip(' ,') for i in (assuntos or '').split('|') if i.strip(' ,')]
    return fold(items[-1]) if items else ''

def par_key(escola, fam, disciplina, label, assuntos):
    return '\x1f'.join([escola, fam, fold(disciplina), topico_banco(label), assunto_qc(assuntos)])

def line_key(texto): return fold(re.sub(r'\s+', ' ', texto or '')).strip()

def proposta(counter, n):
    """counter: {line_key: n questões em que o modelo (estável) escolheu a linha}; n: total de questões do par.
    -> (estado, line_key|None). proposta_par só se n>=MIN_N e a linha líder tem >=80% de n (empate nunca passa de 50%)."""
    if n < MIN_N or not counter: return 'revisar_par', None
    (k, c), = counter.most_common(1)
    if c / n >= THRESH and sum(1 for v in counter.values() if v == c) == 1: return 'proposta_par', k
    return 'revisar_par', None
