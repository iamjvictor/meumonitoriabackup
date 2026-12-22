"""Valida trabalho/lotes/AAAA/decisoes.json contra as regras do lote. Uso: python3 validar_decisoes.py AAAA [AAAA ...]
Sai com código 1 se houver erro. Não acessa banco nem rede."""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(__file__))
from comum import REL, TRAB, EDICOES, paginas

DEFEITOS = {'sem_figura', 'figura_errada', 'figura_parcial', 'figura_partida', 'recorte_curto', 'figura_em_outra_questao',
            'posicao_errada', 'rotulo_azul_texto', 'texto_figura_no_enunciado', 'texto_divergente', 'texto_inventado',
            'alternativa_vazia', 'alternativa_divergente', 'alternativa_inventada', 'cabecalho_rodape_no_texto', 'ilegivel'}
SITUACOES = {'ok', 'corrigida', 'revisao_humana'}
MARK = re.compile(r'\[\[imagem:(\d+)\]\]')


def validar(ano, decisoes, prod, labels_by_pid=None):
    """Retorna lista de erros (strings). Função pura para os testes."""
    erros = []
    E = lambda pid, m: erros.append(f'{pid}: {m}')
    qs = decisoes.get('questoes')
    if not isinstance(qs, list):
        return ['questoes ausente']
    pids = [q.get('pid') for q in qs]
    esperado = [f'iff-{ano}-{n:02d}' for n in range(1, 41)]
    if sorted(pids) != esperado:
        erros.append(f'questões: esperado 40 únicas de {ano}; faltam {sorted(set(esperado) - set(pids))}; repetidas {sorted({p for p in pids if pids.count(p) > 1})}; estranhas {sorted(set(pids) - set(esperado))}')
    pgs = set(paginas(ano))
    for q in qs:
        pid = q.get('pid'); x = prod.get(pid)
        if not x:
            continue
        sit = q.get('situacao')
        if sit not in SITUACOES:
            E(pid, f'situacao inválida {sit!r}'); continue
        figs = q.get('figuras')
        if figs is None and sit != 'revisao_humana':
            E(pid, 'figuras ausente'); continue
        figs = figs or []
        n_atual = len(x['image_urls'])
        for k, f in enumerate(figs, 1):
            if not isinstance(f, dict) or 'alternativa' not in f or 'descricao' not in f:
                E(pid, f'figura {k} sem descricao/alternativa'); continue
            if f.get('alternativa') not in (None, 'A', 'B', 'C', 'D', 'E'):
                E(pid, f'figura {k} alternativa inválida')
            if f.get('origem') == 'atual':
                if not isinstance(f.get('indice'), int) or not 1 <= f['indice'] <= n_atual:
                    E(pid, f'figura {k} indice atual inválido (há {n_atual})')
            elif f.get('origem') == 'recorte':
                b = f.get('bbox')
                if f.get('pagina') not in pgs:
                    E(pid, f'figura {k} página fora da edição')
                if not (isinstance(b, list) and len(b) == 4 and all(isinstance(v, (int, float)) for v in b)):
                    E(pid, f'figura {k} bbox inválida'); continue
                if not (0 <= b[0] < b[2] <= 595.5 and 0 <= b[1] < b[3] <= 842.5) or b[2] - b[0] < 10 or b[3] - b[1] < 8:
                    E(pid, f'figura {k} bbox fora da página ou pequena demais {b}')
            else:
                E(pid, f'figura {k} origem inválida')
        if not isinstance(q.get('defeitos'), list) or any(d not in DEFEITOS for d in q.get('defeitos', [])):
            E(pid, f'defeitos fora do vocabulário {q.get("defeitos")}')
        if sit == 'ok':
            if q.get('enunciado') is not None or q.get('alternativas') is not None:
                E(pid, 'ok não pode trazer enunciado/alternativas')
            if [(f.get('origem'), f.get('indice')) for f in figs] != [('atual', i) for i in range(1, n_atual + 1)]:
                E(pid, 'ok exige manter todas as imagens atuais na ordem')
            if q.get('defeitos'):
                E(pid, 'ok não pode ter defeitos')
            if q.get('figuras_na_prova') != len(figs):
                E(pid, 'figuras_na_prova difere de figuras')
            continue
        if sit == 'revisao_humana' and not (q.get('motivo_revisao') or '').strip():
            E(pid, 'revisao_humana sem motivo')
        if sit == 'corrigida':
            if not q.get('mudanca'):
                E(pid, 'corrigida sem mudanca')
            if not q.get('defeitos'):
                E(pid, 'corrigida sem defeito')
            if q.get('figuras_na_prova') != len(figs):
                E(pid, 'figuras_na_prova difere de figuras')
        en, alts = q.get('enunciado'), q.get('alternativas')
        if sit == 'corrigida' and (not isinstance(en, str) or not isinstance(alts, dict)):
            E(pid, 'corrigida exige enunciado e alternativas completos'); continue
        if en is None and alts is None:
            continue
        if not isinstance(en, str) or not isinstance(alts, dict) or sorted(alts) != list('ABCDE'):
            E(pid, 'enunciado/alternativas incompletos'); continue
        marks = [int(m) for m in MARK.findall(en)]
        alt_marks = {}
        for L, t in alts.items():
            if not isinstance(t, str) or not t.strip():
                E(pid, f'alternativa {L} vazia'); continue
            ms = [int(m) for m in MARK.findall(t)]
            if ms:
                if MARK.sub('', t).strip():
                    E(pid, f'alternativa {L} mistura texto e marcador')
                alt_marks[L] = ms
        todos = marks + [m for ms in alt_marks.values() for m in ms]
        if sorted(todos) != list(range(1, len(figs) + 1)):
            E(pid, f'marcadores {sorted(todos)} não batem com {len(figs)} figuras')
        for L, ms in alt_marks.items():
            for m in ms:
                if 1 <= m <= len(figs) and figs[m - 1].get('alternativa') != L:
                    E(pid, f'figura {m} está na alternativa {L} mas declara {figs[m - 1].get("alternativa")}')
        for k, f in enumerate(figs, 1):
            if f.get('alternativa') and k in marks:
                E(pid, f'figura {k} é de alternativa mas está no enunciado')
        if not MARK.sub('', en).strip():
            E(pid, 'enunciado sem texto')
        if re.search(r'QUEST[ÃA]O\s*\d', en):
            E(pid, 'enunciado contém o título QUESTÃO N')
        if re.search(r'Instituto Federal Fluminense\s*\n?\s*Processo Seletivo|Edital n[ºo°]', en, re.I):
            E(pid, 'enunciado parece conter rodapé')
        for lab in (labels_by_pid or {}).get(pid, []):
            lab = lab.strip()
            if len(lab) >= 4:
                for L, t in [('enunciado', en)] + list(alts.items()):
                    if re.search(r'(?:^|\s)' + re.escape(lab) + r'\s*$', t, re.I | re.M):
                        E(pid, f'rótulo azul "{lab}" ainda no fim de linha de {L}')
    return erros


def main():
    prod = {x['provider_question_id']: x for x in json.load(open(os.path.join(REL, 'entrada', 'producao-readonly.json')))['items']}
    falhou = False
    for ano in map(int, sys.argv[1:]):
        f = os.path.join(TRAB, 'lotes', str(ano), 'decisoes.json')
        seg = json.load(open(os.path.join(TRAB, 'lotes', str(ano), 'segmentos.json')))
        labels = {q['pid']: q['rotulos_azuis_no_segmento'] for q in seg['questoes']}
        erros = validar(ano, json.load(open(f)), prod, labels)
        if erros:
            falhou = True
            print(f'{ano}: {len(erros)} erro(s)'); [print('  -', e) for e in erros]
        else:
            d = json.load(open(f)); c = {}
            for q in d['questoes']:
                c[q['situacao']] = c.get(q['situacao'], 0) + 1
            print(f'{ano}: OK {c}')
    sys.exit(1 if falhou else 0)


if __name__ == '__main__':
    main()
