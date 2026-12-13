"""Testes do E4 (unitários com linhas sintéticas; integração com os PDFs do piloto quando estiverem na máquina).

python -I -m unittest discover -s scripts/militar-provas -p 'test_*.py'
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dedup_provas as D  # noqa: E402
import extrair_provas as E  # noqa: E402


def line(text, x0, y0, page=0, x1=None, h=10):
    return E.Line(page, x0, y0, x1 if x1 is not None else x0 + 6 * len(text), y0 + h, text, (), ((text, tuple(x0 + 6 * i for i in range(len(text)))),))


class NormalizeTest(unittest.TestCase):
    def test_ligaduras_e_acentos_soltos_do_latex(self):
        self.assertEqual(E.normalize('a\x1crma¸c˜oes in\x1cnita'), 'afirmações infinita')
        self.assertEqual(E.normalize('Quest˜ao 1. el´etrico, espec´ıﬁco'), 'Questão 1. elétrico, específico')
        self.assertEqual(E.normalize('  a \t b '), 'a b')


class AlternativesTest(unittest.TestCase):
    def test_varias_alternativas_na_mesma_linha(self):
        ita = E.PROFILES['ita'].alternative
        self.assertEqual(E.split_alternatives('A ( ) 1,00. B ( ) 3,74. C (', ita), [('A', '1,00.'), ('B', '3,74.'), ('C', '')])
        self.assertEqual(E.split_alternatives('prefixo A ( ) x', ita), [(None, 'prefixo'), ('A', 'x')])
        self.assertEqual(E.split_alternatives('[A] 8! [B] 7·7!', E.PROFILES['espcex'].alternative), [('A', '8!'), ('B', '7·7!')])

    def test_geometria_fracao_colunas_e_continuacao(self):
        profile = E.PROFILES['espcex']
        q = E.Question(7, [0], (0, 50))
        q.lines = [
            line('Qual a probabilidade', 62, 59),
            # numeradores acima da linha dos marcadores, em colunas
            line('1', 86, 98, h=6), line('1', 180, 98, h=6),
            E.Line(0, 62, 104, 300, 114, '[A] [B] [C] [D] [E]', (),
                   (('[A] [B] [C] [D] [E]', (62, 66, 70, 74, 155, 159, 163, 167, 250, 254, 258, 262, 345, 349, 353, 357, 440, 444, 448)),)),
            line('12', 83, 113, h=6), line('2', 180, 113, h=6),
            line('c', 270, 106), line('d', 360, 106), line('e', 455, 106),
        ]
        loose = E.build_question(q, profile)
        self.assertEqual(loose, [])
        self.assertEqual(q.stem, ['Qual a probabilidade'])
        self.assertEqual(q.alts['A'], ['1/12'])
        self.assertEqual(q.alts['B'], ['1/2'])
        self.assertEqual([q.alts[k] for k in 'CDE'], [['c'], ['d'], ['e']])

        cont = E.Question(2, [0], (0, 0))
        cont.lines = [line('Enunciado', 62, 10), line('[A] primeira parte', 62, 40), line('continua aqui', 34, 52),
                      line('[B] b', 62, 64), line('[C] c', 62, 76), line('[D] d', 62, 88), line('[E] e', 62, 100),
                      line('Texto solto da próxima questão', 34, 160)]
        loose = E.build_question(cont, profile)
        self.assertEqual(cont.alts['A'], ['primeira parte', 'continua aqui'])
        self.assertEqual([item.text for item in loose], ['Texto solto da próxima questão'])

    def test_numeracao_sequencial_e_texto_base(self):
        profile = E.PROFILES['espcex']
        base = 'Texto-base comprido o bastante para valer como texto de apoio das questões seguintes da prova.'
        lines = [line(base, 34, 10), line('1', 42, 40), line('Pergunta um', 62, 42)]
        lines += [line(f'[{k}] x', 62, 60 + 12 * i) for i, k in enumerate('ABCDE')]
        lines += [line('5 de abril', 40, 130)]  # número fora de sequência não abre questão
        lines += [line('2', 42, 200), line('Pergunta dois', 62, 202)] + [line(f'[{k}] y', 62, 220 + 12 * i) for i, k in enumerate('ABCDE')]
        questions, issues = E.segment(lines, profile)
        self.assertEqual([q.numero for q in questions], [1, 2])
        self.assertEqual(questions[0].base_text, base)
        self.assertEqual(questions[1].base_text, base, 'sobra curta (<80) não troca o texto-base')
        self.assertEqual(issues, [])


class AnswerGridTest(unittest.TestCase):
    def test_grade_por_cabecalho(self):
        words = [(106, 258, 0, 0, 'Física'), (282, 258, 0, 0, 'Português'),
                 (98, 274, 0, 0, '1'), (140, 274, 0, 0, 'C'), (284, 274, 0, 0, '21'), (329, 274, 0, 0, 'D'),
                 (98, 289, 0, 0, '2'), (140, 289, 0, 0, 'X'), (284, 289, 0, 0, '22'), (329, 289, 0, 0, 'E')]
        import re
        grid = E.parse_answer_grid(words, re.compile(r'Física|Português'))
        self.assertEqual(grid, {'Física': {1: 'C', 2: 'anulada'}, 'Português': {21: 'D', 22: 'E'}})


class CoverTest(unittest.TestCase):
    class Doc(list):
        pass

    class Page:
        def __init__(self, text):
            self.text = text

        def get_text(self):
            return self.text

    def test_ano_da_capa(self):
        doc = self.Doc([self.Page('VESTIBULAR 2015 GABARITO')])
        E.verify_cover(doc, {'escola': 'ita', 'ano_aplicacao': '2014', 'arquivo': 'x'})
        with self.assertRaises(E.CoverYearError):
            E.verify_cover(doc, {'escola': 'ita', 'ano_aplicacao': '2015', 'arquivo': 'x'})
        with self.assertRaises(E.CoverYearError):
            E.verify_cover(self.Doc([self.Page('Concurso de admissão 2021')]), {'escola': 'espcex', 'ano_aplicacao': '2020', 'arquivo': 'x'})


class DedupTest(unittest.TestCase):
    def test_banco_qc_e_prova_casada(self):
        texto = 'um corpo de massa dois quilos cai de uma altura de dez metros em queda livre determine a velocidade final ao tocar o solo'
        with tempfile.TemporaryDirectory() as tmp:
            itens = os.path.join(tmp, 'itens.jsonl')
            with open(itens, 'w') as handle:
                handle.write(json.dumps({'id': 'b1', 'statement_text': texto, 'alternatives': [], 'exam_name': 'P', 'exam_year': 2016}) + '\n')
                handle.write(json.dumps({'id': 'b2', 'statement_text': 'outra questão com enunciado formatado de outro jeito e fórmula x elevado ao quadrado mais um igual a zero resolva',
                                         'alternatives': [], 'exam_name': 'P', 'exam_year': 2016}) + '\n')
            bank = D.load_bank(itens)
            qc = D.Index()
            qc.add('Q9', 'questão do qconcursos que não está no banco sobre a revolução francesa e suas causas econômicas principais')
            recs = [
                {'id_staging': 'a', 'escola': 'ita', 'concurso_edicao': 'V', 'dia_codigo': 'f', 'enunciado': texto, 'alternativas': {}},
                {'id_staging': 'b', 'escola': 'ita', 'concurso_edicao': 'V', 'dia_codigo': 'f', 'enunciado': 'questão com enunciado formatado diferente e a fórmula x² + 1 = 0 sem solução real', 'alternativas': {}},
                {'id_staging': 'c', 'escola': 'ita', 'concurso_edicao': 'V', 'dia_codigo': 'f', 'enunciado': 'questão do qconcursos que não está no banco sobre a revolução francesa e suas causas', 'alternativas': {}},
            ]
            counts = D.mark(recs, bank, qc, {'Q1': 'b1'})
        self.assertEqual(recs[0]['status_dedup'], 'existe_banco')
        self.assertEqual(recs[2]['status_dedup'], 'nova_com_qc', 'no QC mas fora do banco: entra, com o código como evidência')
        self.assertIn(recs[1]['status_dedup'], {'existe_banco', 'nova'})
        self.assertEqual(sum(v for k, v in counts.items() if k != 'conferir'), 3)


class EearTest(unittest.TestCase):
    class Page:
        def __init__(self, words):
            self.words = words

        def get_text(self, kind='text'):
            return self.words

    def test_gabarito_no_caderno_ignora_codigo_do_titulo(self):
        words = [(268, 35, 340, 45, 'GABARITO'), (348, 35, 390, 45, 'OFICIAL'), (260, 51, 300, 60, 'CÓDIGO'), (322, 51, 335, 60, '81'),
                 (80, 88, 130, 98, 'Português'), (216, 88, 250, 98, 'Inglês'),
                 (90, 118, 100, 128, '01'), (123, 118, 130, 128, 'B'), (220, 118, 230, 128, '25'), (247, 118, 255, 128, 'Anulada')]
        grid = E.eear_answer_grid(self.Page(words))
        self.assertEqual(grid, {1: ('B', 'Português'), 25: ('anulada', 'Inglês')})

    def test_duas_colunas_e_versoes_do_mesmo_caderno(self):
        left, right = line('01 – esquerda', 45, 50), line('02 – direita', 300, 40)
        self.assertEqual([l.text for l in E.column_order([right, left], 595)], ['01 – esquerda', '02 – direita'])
        recs = [{'concurso_edicao': 'CFS 1/2023', 'modalidade': 'BCT', 'dia_codigo': code, 'qualidade': [], 'gabarito_status': 'definitivo'}
                for code, n in (('código 81', 96), ('código 83', 95)) for _ in range(n)]
        self.assertEqual(E.collapse_versions(recs), {'versoes_descartadas': 95})
        self.assertEqual({r['versao_caderno'] for r in recs if r['dia_codigo'] == 'código 81'}, {'canonico'})

    def test_repetida_no_staging(self):
        texto = 'assinale a alternativa em que a concordância verbal está de acordo com a norma padrão da língua portuguesa escrita'
        recs = [{'id_staging': f'x{i}', 'escola': 'eear', 'concurso_edicao': 'EAGS 2023', 'dia_codigo': f'c{i}', 'enunciado': texto, 'alternativas': {}} for i in range(2)]
        counts = D.mark(recs, D.Index(), None)
        self.assertEqual([r['status_dedup'] for r in recs], ['nova', 'repetida_no_staging'])
        self.assertEqual(recs[1]['dedup_staging']['id_staging'], 'x0')
        self.assertEqual(counts['repetida_no_staging'], 1)


PILOT = os.path.expanduser('~/OpenBot/Shared/Specs/militar-20261212/provas-antigas')


@unittest.skipUnless(E.fitz is not None and os.path.exists(os.path.join(PILOT, 'inventario.csv')), 'PDFs do piloto ausentes')
class PilotIntegrationTest(unittest.TestCase):
    def test_piloto_ita_2015_e_espcex_2020(self):
        with tempfile.TemporaryDirectory() as out:
            with open(os.devnull, 'w') as devnull:
                stdout, sys.stdout = sys.stdout, devnull
                try:
                    E.main(['--raiz', PILOT, '--saida', out, '--grupo', 'ita:Vestibular ITA 2015', '--grupo', 'espcex:ESPCEX 2020'])
                finally:
                    sys.stdout = stdout
            path = os.path.join(out, 'questoes-staging.jsonl')
            self.assertEqual(oct(os.stat(path).st_mode & 0o777), '0o600')
            with open(path, encoding='utf-8') as handle:
                recs = [json.loads(l) for l in handle]
        self.assertEqual(len(recs), 200, 'ITA 5×20 objetivas + EsPCEx 44 + 56')
        self.assertEqual(len({r['id_staging'] for r in recs}), 200)
        self.assertTrue(all(sorted(r['alternativas']) == list('ABCDE') and all(r['alternativas'].values()) for r in recs))
        self.assertTrue(all(r['gabarito'] in {'A', 'B', 'C', 'D', 'E', 'anulada'} for r in recs))
        # anuladas no gabarito oficial: ITA Inglês 9 ("*", com observação) e EsPCEx Modelo D 39 ("Anulada")
        self.assertEqual(sorted((r['dia_codigo'], r['numero']) for r in recs if r['gabarito'] == 'anulada'), [('Modelo D', 39), ('ingles_2015', 9)])
        ita = [r for r in recs if r['escola'] == 'ita']
        self.assertEqual({r['ano_aplicacao'] for r in ita}, {2014}, 'Vestibular 2015 aplicado em 2014 (N-1)')
        self.assertEqual(sorted(r['numero'] for r in ita if r['materia'] == 'Português'), list(range(21, 41)))
        espcex = [r for r in recs if r['escola'] == 'espcex']
        self.assertEqual(sum(1 for r in espcex if r['materia'] == 'Física'), 12)


if __name__ == '__main__':
    unittest.main()
