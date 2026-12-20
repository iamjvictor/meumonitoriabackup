import unittest

import iff_quimica_reclassificacao as mod

PROGRAMA = """1. Atomística
   - Teorias Atômicas
   - Estrutura do átomo e Grandezas
   - Semelhanças Atômicas
2. Propriedades da Matéria
   - Densidade, Solubilidade, P.F e P.E
   - Estados físicos e mudanças de estado
   - Gráficos de Transformações da Matéria
   - Transformações Físicas e Químicas
3. Substâncias e Misturas
   - Elementos, símbolos, tipos de substância
   - Sistema Homogêneo e Heterogêneo
   - Métodos de Separação de Mistura
4. Noções de Inorgânica
   - Propriedades Periódicas
   - Noções de Funções Inorgânicas
"""


def mk_item(qid, statement, topic='Tema antigo', num=23, images=None, status='IMPORTED'):
    return {
        'id': qid,
        'exam_name': 'IFF - Processo Seletivo 2020 - Cursos Técnicos',
        'exam_year': 2020,
        'status': status,
        'subject': 'Ciências Naturais',
        'topic': topic,
        'subtopic': 'Mecânica' if topic == 'Física' else None,
        'subsubtopic': 'Cinemática' if topic == 'Física' else None,
        'statement_text': statement,
        'alternatives': [{'label': 'A', 'text': 'opção A', 'isCorrect': True}],
        'correct_answer': 'A',
        'image_urls': images or [],
        'raw_payload': {'numero': num},
        'content_hash': f'hash-{qid}',
        'competencias': [],
    }


class QuimicaReclassificacaoTest(unittest.TestCase):
    def setUp(self):
        self.cat = mod.parse_programa_quimica(PROGRAMA)
        self.idx = mod.catalog_index(self.cat)

    def test_catalogo_12_itens_com_linhas_exatas(self):
        self.assertEqual(len(self.cat), 12)
        rows = mod.catalog_rows(self.cat)
        first = rows[0]
        self.assertEqual(
            (first['banco_subject'], first['banco_topic'], first['banco_subtopic'], first['banco_subsubtopic']),
            ('Ciências Naturais', 'Química', 'Atomística', 'Teorias Atômicas'),
        )
        self.assertEqual(first['fonte'], 'programa enviado pelo usuário 20/12/2026 (linha 2)')

    def test_rejeita_motivo_generico_fora_escopo_e_revisao(self):
        it = mk_item('q1', 'Sobre os tecidos animais é incorreto afirmar:')
        with self.assertRaisesRegex(mod.ValidationError, 'motivo específico'):
            mod.validate_and_decide(
                {'question_id': 'q1', 'disciplina': 'BIOLOGIA', 'motivo': 'não identificado como conteúdo de Química'},
                it,
                self.idx,
            )
        it_chem = mk_item('q2', 'Potássio K, prótons, KOH e óxido KO.')
        with self.assertRaisesRegex(mod.ValidationError, 'motivo concreto'):
            mod.validate_and_decide(
                {
                    'question_id': 'q2',
                    'disciplina': 'QUIMICA',
                    'decisao': 'revisão humana',
                    'motivo': 'conteúdo de Química fora do programa ou dúvida de classificação',
                },
                it_chem,
                self.idx,
            )

    def test_protege_questoes_de_fisica_ja_aplicadas(self):
        it_phys = mk_item('pf1', 'Calcule a velocidade média do carro.', topic='Física', num=21)
        with self.assertRaisesRegex(mod.ValidationError, 'FISICA_PROTEGIDA'):
            mod.validate_and_decide(
                {'question_id': 'pf1', 'disciplina': 'FISICA', 'motivo': 'Física: cinemática escalar'},
                it_phys,
                self.idx,
            )
        ok = mod.validate_and_decide(
            {'question_id': 'pf1', 'disciplina': 'FISICA_PROTEGIDA', 'motivo': 'protegida — Física aplicada no PR #47'},
            it_phys,
            self.idx,
        )
        self.assertEqual(ok['status'], 'protegida — Física aplicada')

    def test_rejeita_rotulo_colado_como_evidencia_e_exige_imagem_verificada(self):
        it_lbl = mk_item('q3', 'Gasolina, gelo e grafite são exemplos de: substâncias')
        with self.assertRaisesRegex(mod.ValidationError, 'rótulo colado|evidência'):
            mod.validate_and_decide(
                {
                    'question_id': 'q3',
                    'disciplina': 'QUIMICA',
                    'decisao': 'aceita',
                    'area': 'Substâncias e Misturas',
                    'item': 'Elementos, símbolos, tipos de substância',
                    'confianca': 'alta',
                    'evidencia': 'substâncias',
                    'rotulo_colado': 'substâncias',
                },
                it_lbl,
                self.idx,
            )
        it_img = mk_item('q4', 'O gráfico abaixo representa os processos de fusão e ebulição de uma substância pura.', images=['https://x/g.jpg'])
        with self.assertRaisesRegex(mod.ValidationError, 'imagem verificada'):
            mod.validate_and_decide(
                {
                    'question_id': 'q4',
                    'disciplina': 'QUIMICA',
                    'decisao': 'aceita',
                    'area': 'Propriedades da Matéria',
                    'item': 'Gráficos de Transformações da Matéria',
                    'confianca': 'alta',
                    'evidencia': 'O gráfico abaixo representa os processos de fusão e ebulição de uma substância pura.',
                    'imagem_verificada': 'não',
                },
                it_img,
                self.idx,
            )

    def test_amostra_cega_inclui_aceitas_e_revisao_sem_vazar_sugestao(self):
        items = [mk_item(f'p{i}', 'Velocidade média.', topic='Física', num=i) for i in range(29)]
        items.append(mk_item('c1', 'Gasolina, gelo e grafite são, respectivamente, exemplos de:', num=30))
        items.append(mk_item('r1', 'O potássio é um elemento químico de número atômico 19.', num=31))
        items.append(mk_item('b1', 'Sobre os tecidos animais é INCORRETO afirmar:', num=32))
        hyps = {
            f'p{i}': {'question_id': f'p{i}', 'disciplina': 'FISICA_PROTEGIDA', 'motivo': 'protegida'}
            for i in range(29)
        }
        hyps['c1'] = {
            'question_id': 'c1',
            'disciplina': 'QUIMICA',
            'decisao': 'aceita',
            'area': 'Substâncias e Misturas',
            'item': 'Elementos, símbolos, tipos de substância',
            'confianca': 'alta',
            'evidencia': 'Gasolina, gelo e grafite são, respectivamente, exemplos de:',
        }
        hyps['r1'] = {
            'question_id': 'r1',
            'disciplina': 'QUIMICA',
            'decisao': 'revisão humana',
            'motivo': 'questão multiárea cobrindo símbolo, estrutura atômica, óxido/base e ligação iônica',
        }
        hyps['b1'] = {
            'question_id': 'b1',
            'disciplina': 'BIOLOGIA',
            'motivo': 'Biologia (histologia animal): características dos tecidos epitelial, muscular e conjuntivo',
        }
        export = {'total': len(items), 'items': items}
        rev = mod.build_review(self.cat, export, hyps)
        plan = mod.application_plan(rev['rows'], export)
        self.assertEqual([c['id'] for c in plan['changes']], ['c1'])
        csv_rows, json_rows = mod.blind_sample(export, rev['rows'])
        self.assertEqual([r['id'] for r in json_rows], ['c1', 'r1'])
        self.assertNotIn('nova_sugestao', json_rows[0])
        self.assertNotIn('topic', json_rows[0])
        self.assertEqual(csv_rows[0]['ref_area'], '')


if __name__ == '__main__':
    unittest.main()
