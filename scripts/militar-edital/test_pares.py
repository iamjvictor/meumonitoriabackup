import collections, unittest
from pares_lib import proposta, par_key, topico_banco, assunto_qc, familia, line_key, THRESH, MIN_N
from escala_lib import verificar_catalogo, linha_chave
C = collections.Counter

class T(unittest.TestCase):
    def test_limiar_80(self):
        self.assertEqual(proposta(C({'x': 8, 'y': 2}), 10), ('proposta_par', 'x'))     # 80% exato passa
        self.assertEqual(proposta(C({'x': 7, 'y': 3}), 10)[0], 'revisar_par')           # 70% não
        self.assertEqual(proposta(C({'x': 4}), 5)[0], 'proposta_par')                   # 4/5 = 80% passa
    def test_n_minimo(self):
        self.assertEqual(MIN_N, 5)
        self.assertEqual(proposta(C({'x': 4}), 4)[0], 'revisar_par')                    # n<5 nunca propõe
        self.assertEqual(proposta(C({'x': 5}), 5), ('proposta_par', 'x'))
    def test_empate_e_sem_linha(self):
        self.assertEqual(proposta(C({'x': 5, 'y': 5}), 10)[0], 'revisar_par')           # empate
        self.assertEqual(proposta(C(), 12), ('revisar_par', None))                      # modelo sem linha estável
        self.assertEqual(proposta(C({'x': 3}), 12)[0], 'revisar_par')                   # instáveis contam no n
    def test_par_sem_qc(self):
        a = par_key('EEAR', 'CFS', 'Inglês', 'Língua Inglesa > Verbos', '')
        self.assertTrue(a.endswith('\x1f'))                                             # QC vazio é parte da chave
        self.assertNotEqual(a, par_key('EEAR', 'CFS', 'Inglês', 'Língua Inglesa > Verbos', 'Tempos | Present'))
        self.assertEqual(par_key('EEAR', 'CFS', 'Inglês', 'Língua Inglesa > Verbos', 'x'), par_key('EEAR', 'CFS', 'inglês', 'Língua Inglesa > VERBOS', 'X'))
    def test_chaves(self):
        self.assertEqual(topico_banco('Matemática'), '')                                # só disciplina: genérico
        self.assertEqual(topico_banco('Física > Mecânica > Dinâmica'), 'dinamica')
        self.assertEqual(assunto_qc('Sintaxe | Termos essenciais , |'), 'termos essenciais')
        self.assertEqual(familia('EAGS-B 2017'), 'EAGS-B'); self.assertEqual(familia('CFS 1/2021'), 'CFS')
        self.assertEqual(line_key('A  |  B'), line_key('a | b'))

class Catalogo(unittest.TestCase):
    ROW = dict(edicao='EAGS 2022', disciplina='D', materia='M', topico='T', subtopico='S')
    def test_catalogo_defasado_e_detectado(self):
        rows = [dict(self.ROW, registro=1)]
        from escala_lib import line_text
        cat = {'aeronautica.csv|x|y': {'D': [{'registro': 3, 'texto': line_text(self.ROW)}]}}
        self.assertEqual(verificar_catalogo(cat, {'aeronautica.csv': [dict(self.ROW), dict(self.ROW)]}), [])
        self.assertEqual(len(verificar_catalogo(cat, {'aeronautica.csv': [dict(self.ROW, topico='outro'), dict(self.ROW, topico='deslocado')]})), 1)
        self.assertEqual(len(verificar_catalogo(cat, {'aeronautica.csv': [dict(self.ROW)]})), 1)   # arquivo ficou menor
    def test_linha_chave_independe_do_registro(self):
        self.assertEqual(linha_chave(dict(self.ROW, _registro=5)), linha_chave(dict(self.ROW, _registro=80)))
        self.assertNotEqual(linha_chave(self.ROW), linha_chave(dict(self.ROW, subtopico='S2')))
class Aplicacao(unittest.TestCase):
    def test_mapa_aprovado_resolve_linha_por_texto_na_edicao_da_questao(self):
        from pares_topico import mapa_aprovado
        k = 'EEAR\x1fCFS\x1fx\x1ft\x1f'
        g = {k: [dict(id='q1', programa='p1'), dict(id='q2', programa='p2')]}
        cat = {'p1': {'D': [{'registro': 10, 'texto': 'D | M | T'}]}, 'p2': {'D': [{'registro': 77, 'texto': 'd | m | t'}, {'registro': 78, 'texto': 'outra'}]}}
        rows = [dict(par_id='A', estado_par='proposta_par', _k=k, _lk=line_key('D | M | T')), dict(par_id='B', estado_par='revisar_par', _k=k, _lk='')]
        self.assertEqual(mapa_aprovado(rows, g, cat, {'A', 'B'}), {'q1': ('A', 10), 'q2': ('A', 77)})   # número muda por edição; par B não aprovável
        self.assertEqual(mapa_aprovado(rows, g, cat, set()), {})                                          # sem aprovação do QA, nada se aplica
if __name__ == '__main__': unittest.main()
