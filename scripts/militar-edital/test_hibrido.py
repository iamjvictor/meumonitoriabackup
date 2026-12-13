import unittest
from hibrido_lib import map_banco, map_qc, concordancia, decidir, banco_terms, qc_terms
LINES = [dict(registro=10, disciplina='Matemática', texto='Matemática | Álgebra | Funções | Função do 2º grau e inequações'),
         dict(registro=11, disciplina='Matemática', texto='Matemática | Geometria | Triângulos | Semelhança de triângulos'),
         dict(registro=20, disciplina='Português', texto='Português | Morfologia | Preposições | regência verbal'),
         dict(registro=30, disciplina='Inglês', texto='Inglês | Gramática | Verbos | tempos verbais')]
OK = dict(disciplina='Matemática', idioma={'en': 0.0}, registro=10, registro_b=10, motivo_pre='', erro='')

class T(unittest.TestCase):
    def test_mapeamento_deterministico(self):
        a = map_banco('Matemática > Triângulos', LINES); b = map_banco('Matemática > Triângulos', list(reversed(LINES)))
        self.assertEqual(a, [11]); self.assertEqual(a, b)
        self.assertEqual(map_qc('Matemática', 'Funções | Função de 2º Grau ou Função Quadrática e Inequações', LINES), [])  # stems demais: sem chute
        self.assertEqual(map_qc('Português', 'Morfologia | Preposições | Regência verbal', LINES), [20])

    def test_disciplina_e_rotulo_generico(self):
        self.assertEqual(map_banco('Matemática', LINES), [])                      # só disciplina => sem mapeamento
        self.assertEqual(map_banco('Português > Triângulos', LINES), [])          # disciplina incompatível
        self.assertEqual(map_banco('Língua Inglesa > Verbos | Verbs', LINES), [30])  # alias + alternativas '|'
        self.assertEqual(banco_terms('Língua Portuguesa')[1], [])

    def test_ambiguo_nao_mapeia(self):
        many = [dict(registro=i, disciplina='Matemática', texto='Matemática | Funções | x') for i in range(1, 6)]
        self.assertEqual(map_banco('Matemática > Funções', many), [])

    def test_aceita_a_mais_b(self):
        self.assertEqual(concordancia(10, [10], []), 'a+b'); self.assertEqual(concordancia(10, [10], [10]), 'a+b+c')
        self.assertEqual(decidir(OK, 10, [10], [])[0], 'aceito')

    def test_so_c_nao_aceita_sozinha(self):
        self.assertEqual(decidir(dict(OK, registro=0, registro_b=0), 0, [], [10])[0], 'revisao_humana')  # sem (a): c sozinha não aceita
        self.assertEqual(concordancia(0, [], [10]), 'nenhuma')
        self.assertEqual(decidir(OK, 10, [11], [])[0], 'revisao_humana')        # (a) estável sem concordar
        self.assertEqual(decidir(OK, 10, [], [10], 'alta')[0], 'aceito')        # a+c com (a) estável e confiança alta aceita
        self.assertEqual(decidir(OK, 10, [], [10], 'Alta')[0], 'aceito')
        self.assertEqual(decidir(OK, 10, [], [10], 'média'), ('revisao_humana', 'a+c exige confiança alta da linha do edital'))
        self.assertEqual(decidir(OK, 10, [], [10], '')[0], 'revisao_humana')    # confiança desconhecida não aceita a+c
        self.assertEqual(decidir(OK, 10, [10], [], 'média')[0], 'aceito')       # a+b não depende da confiança
        self.assertEqual(decidir(OK, 10, [10], [10, 11], 'média')[0], 'aceito') # a+b+c: o b sustenta, c com 2 linhas não pesa
        # QC com mais de uma linha candidata: sem desempate automático, mesmo com confiança alta (EsPCEx 385/387)
        self.assertEqual(decidir(OK, 10, [], [10, 11], 'alta'), ('revisao_humana', 'QC com várias linhas'))
        self.assertEqual(decidir(OK, 10, [], [10, 11], 'média'), ('revisao_humana', 'QC com várias linhas'))

    def test_fora_do_programa(self):
        nada = dict(OK, registro=0, registro_b=0)
        self.assertEqual(decidir(nada, 0, [], [])[0], 'revisao_humana')       # fora do programa deixou de ser decisão
        self.assertEqual(decidir(nada, 0, [11], [])[0], 'revisao_humana')       # banco mapeia => revisão, não fora
        self.assertEqual(decidir(nada, 0, [], [11])[0], 'revisao_humana')       # QC mapeia => revisão
        self.assertEqual(decidir(dict(OK, registro=10, registro_b=0), 0, [], [])[0], 'revisao_humana')  # instável não é fora

    def test_pre_guardas(self):
        self.assertEqual(decidir(dict(OK, motivo_pre='imagem'), 10, [10], [])[0], 'imagem')
        self.assertEqual(decidir(dict(OK, idioma={'en': 0.5}), 10, [10], [])[0], 'idioma_misto')
        self.assertEqual(decidir(dict(OK, disciplina='ABSTER'), 0, [], [])[0], 'revisao_humana')
    def test_especifica_aceita_materia_nao_comum(self):
        L = [dict(registro=5, disciplina='Específica: Radiologia', texto='Específica: Radiologia | Física das radiações | Raios X | produção')]
        self.assertEqual(map_banco('Conhecimentos Específicos > Raios X', L), [5])
        self.assertEqual(map_banco('Língua Portuguesa > Raios X', L), [])
if __name__ == '__main__': unittest.main()
