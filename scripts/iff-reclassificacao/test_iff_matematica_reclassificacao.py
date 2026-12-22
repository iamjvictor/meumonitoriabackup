import csv
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import iff_matematica_reclassificacao as mod

PROGRAMA = """# Programa

1. Aritmética e conjuntos numéricos
   - Operações com números inteiros e decimais
   - Frações e operações com frações
   - MMC e MDC
   - Potenciação e radiciação
   - Notação científica
2. Álgebra e equações
   - Equação de 1º grau
   - Equação de 2º grau
   - Sistemas de equações de 1º grau
   - Razão e proporção
   - Regra de três
   - Porcentagem
3. Funções
   - Função de 1º grau
4. Geometria
   - Geometria plana
   - Geometria espacial
5. Estatística, probabilidade e análise de dados
   - Estatística e análise de gráficos
   - Probabilidade
   - Análise combinatória
"""


def mk_item(qid, statement, num=11, images=None, status='IMPORTED', year=2020, alts=None):
    return {
        'id': qid,
        'exam_name': f'IFF - Processo Seletivo {year} - Cursos Técnicos',
        'exam_year': year,
        'status': status,
        'subject': 'Matemática',
        'topic': 'Números e operações/álgebra e funções.',
        'subtopic': None,
        'subsubtopic': None,
        'statement_text': statement,
        'alternatives': alts or [{'label': 'A', 'text': 'opção A', 'isCorrect': True}],
        'correct_answer': 'A',
        'image_urls': images or [],
        'raw_payload': {'numero': num},
        'content_hash': f'hash-{qid}',
    }


def hyp(qid, **kw):
    base = {
        'question_id': qid,
        'materia_identificada': 'MATEMATICA',
        'area': 'Álgebra e equações',
        'item': 'Porcentagem',
        'decisao': 'aceita',
        'aproximacao': 'não',
        'motivo': f'Calcular desconto percentual sobre o preço ({qid}).',
        'evidencia': 'ou à vista com desconto de 7%',
        'confianca': 'alta',
        'imagem_verificada': 'não se aplica',
        'rotulo_colado': '',
        'observacao': '',
    }
    base.update(kw)
    return base


STMT = 'Um fogão é vendido por R$1535,00 em três vezes, ou à vista com desconto de 7%.'


class MatematicaReclassificacaoTest(unittest.TestCase):
    def setUp(self):
        self.cat = mod.parse_programa(PROGRAMA)
        self.idx = mod.catalog_index(self.cat)

    def test_catalogo_5_areas_17_itens_com_linhas_e_dois_niveis(self):
        self.assertEqual(len(self.cat), 17)
        self.assertEqual(len({c['area'] for c in self.cat}), 5)
        first = mod.catalog_rows(self.cat)[0]
        self.assertEqual(
            (first['banco_subject'], first['banco_topic'], first['banco_subtopic'], first['banco_subsubtopic']),
            ('Matemática', 'Aritmética e conjuntos numéricos', 'Operações com números inteiros e decimais', ''),
        )
        self.assertEqual(first['fonte'], 'programa enviado pelo usuário 22/12/2026 (linha 4)')

    def test_programa_com_item_a_mais_ou_a_menos_e_rejeitado(self):
        with self.assertRaisesRegex(mod.ValidationError, '17 itens'):
            mod.parse_programa(PROGRAMA + '   - Função de 2º grau\n')
        with self.assertRaisesRegex(mod.ValidationError, '17 itens'):
            mod.parse_programa(PROGRAMA.replace('   - Análise combinatória\n', ''))

    def test_item_fora_da_lista_e_rejeitado(self):
        it = mk_item('q1', STMT)
        with self.assertRaisesRegex(mod.ValidationError, 'fora do catálogo'):
            mod.validate_and_decide(hyp('q1', area='Funções', item='Função de 2º grau'), it, self.idx)

    def test_toda_questao_de_matematica_exige_item_inclusive_revisao(self):
        it = mk_item('q1', STMT)
        with self.assertRaisesRegex(mod.ValidationError, 'exige área e item'):
            mod.validate_and_decide(
                hyp('q1', decisao='revisão humana', area='', item='',
                    motivo='O gráfico citado não foi importado; as alternativas dependem dele. Sugestão: nenhuma'),
                it, self.idx,
            )

    def test_aproximacao_exige_justificativa_individual(self):
        it = mk_item('q1', STMT)
        with self.assertRaisesRegex(mod.ValidationError, 'Aproximação'):
            mod.validate_and_decide(hyp('q1', aproximacao='sim', observacao=''), it, self.idx)
        res = mod.validate_and_decide(
            hyp('q1', aproximacao='sim',
                observacao='Aproximação: juros simples não constam; a resolução é cálculo percentual direto.'),
            it, self.idx,
        )
        self.assertEqual(res['status'], 'aceita')

    def test_evidencia_deve_ser_literal_e_nao_rotulo_colado(self):
        it = mk_item('q1', STMT + ' porcentagem')
        with self.assertRaisesRegex(mod.ValidationError, 'trecho literal'):
            mod.validate_and_decide(hyp('q1', evidencia='desconto de dez por cento'), it, self.idx)
        with self.assertRaisesRegex(mod.ValidationError, 'rótulo colado'):
            mod.validate_and_decide(
                hyp('q1', evidencia='7%. porcentagem', rotulo_colado='7%. porcentagem'), it, self.idx
            )

    def test_evidencia_pode_vir_da_alternativa_quando_enunciado_e_so_comando(self):
        it = mk_item('q1', 'Assinale a alternativa correta.',
                     alts=[{'label': 'B', 'text': 'Com 9m3 de água, consegue-se encher 4 caixas d’água'}])
        res = mod.validate_and_decide(
            hyp('q1', area='Geometria', item='Geometria espacial',
                evidencia='Com 9m3 de água, consegue-se encher 4 caixas'),
            it, self.idx,
        )
        self.assertEqual(res['evidencia_origem'], 'alternativa')

    def test_imagem_nao_verificada_bloqueia_aceite(self):
        it = mk_item('q1', STMT, images=['https://example.invalid/fig.png'])
        with self.assertRaisesRegex(mod.ValidationError, 'imagem verificada'):
            mod.validate_and_decide(hyp('q1', imagem_verificada='não'), it, self.idx)

    def test_revisao_exige_motivo_concreto_e_sugestao(self):
        it = mk_item('q1', STMT)
        with self.assertRaisesRegex(mod.ValidationError, 'motivo concreto'):
            mod.validate_and_decide(hyp('q1', decisao='revisão humana', motivo='texto truncado'), it, self.idx)
        with self.assertRaisesRegex(mod.ValidationError, 'sugestão'):
            mod.validate_and_decide(
                hyp('q1', decisao='revisão humana',
                    motivo='As cinco alternativas estão vazias no banco e não é possível conferir a resposta.'),
                it, self.idx,
            )

    def test_fora_do_escopo_so_para_outra_materia_sem_item(self):
        it = mk_item('q1', 'Sobre os tecidos animais é incorreto afirmar:')
        with self.assertRaisesRegex(mod.ValidationError, 'fora do escopo'):
            mod.validate_and_decide(hyp('q1', decisao='fora do escopo'), it, self.idx)
        res = mod.validate_and_decide(
            hyp('q1', materia_identificada='OUTRA_MATERIA', decisao='fora do escopo', area='', item='',
                motivo='Biologia: tecidos animais cadastrada por engano em Matemática'),
            it, self.idx,
        )
        self.assertEqual(res['status'], 'fora do escopo')

    def _export(self, items, others=None):
        return {'total': len(items), 'items': items, 'otherSubjects': others or [], 'iffBySubjectStatus': []}

    def test_reconciliacao_motivos_individuais_e_plano_com_sha_compativel(self):
        items = [mk_item('q1', STMT, num=11), mk_item('q2', STMT, num=12, status='REJECTED')]
        hyps = {
            'q1': hyp('q1'),
            'q2': hyp('q2', decisao='revisão humana', confianca='média',
                      motivo='As cinco alternativas estão vazias no banco (q2). Sugestão: Porcentagem'),
        }
        review = mod.build_review(self.cat, self._export(items), hyps)
        rec = review['counts']['reconciliacao']
        self.assertEqual((rec['aceitas'], rec['revisao_humana'], rec['fora_escopo'], rec['total']), (1, 1, 0, 2))
        plan = mod.application_plan(review['rows'], self._export(items))
        self.assertEqual([c['id'] for c in plan['changes']], ['q1'])
        proposed = plan['changes'][0]['proposed']
        self.assertIsNone(proposed['subsubtopic'])
        self.assertEqual(proposed['taxonomyPath'], ['Matemática', 'Álgebra e equações', 'Porcentagem'])
        payload = json.dumps(plan['changes'], ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
        self.assertEqual(plan['sha256'], hashlib.sha256(payload).hexdigest())

        hyps['q2'] = hyp('q2', motivo=hyps['q1']['motivo'])
        with self.assertRaisesRegex(mod.ValidationError, 'motivos repetidos'):
            mod.build_review(self.cat, self._export(items), hyps)

    def test_hipoteses_divergentes_do_export_sao_rejeitadas(self):
        items = [mk_item('q1', STMT)]
        with self.assertRaisesRegex(mod.ValidationError, 'divergentes'):
            mod.build_review(self.cat, self._export(items), {'q1': hyp('q1'), 'q9': hyp('q9')})

    def test_conferencia_de_cadastro_em_outra_materia_pela_numeracao(self):
        items = [mk_item('q1', STMT, num=11), mk_item('q2', STMT, num=12)]
        ok = mod.misfiled_check(self._export(items, [{'exam_year': 2020, 'numero': 13, 'subject': 'História'}]))
        self.assertEqual(ok['suspeitas'], [])
        items = [mk_item('q1', STMT, num=11), mk_item('q2', STMT, num=13)]
        bad = mod.misfiled_check(self._export(items, [{'exam_year': 2020, 'numero': 12, 'subject': 'Geografia'}]))
        self.assertEqual(bad['suspeitas'], ['2020-Q12 (Geografia)'])
        self.assertFalse(bad['edicoes']['2020']['numeracao_continua'])

    def test_amostra_cega_sem_sugestao_nem_classificacao_atual_e_hash(self):
        items = [mk_item('q1', STMT)]
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / 'programa.md').write_text(PROGRAMA, encoding='utf-8')
            (tmp / 'export.json').write_text(json.dumps(self._export(items)), encoding='utf-8')
            with (tmp / 'h.csv').open('w', encoding='utf-8', newline='') as fh:
                w = csv.DictWriter(fh, fieldnames=list(hyp('q1').keys()))
                w.writeheader()
                w.writerow(hyp('q1'))
            summary = mod.generate_all(tmp / 'programa.md', tmp / 'export.json', tmp / 'h.csv', tmp / 'out')
            sample = (tmp / 'out' / 'amostra-cega' / 'amostra-cega-qa1.json').read_text(encoding='utf-8')
            for forbidden in ('Porcentagem', 'Números e operações', 'nova_sugestao', 'topic'):
                self.assertNotIn(forbidden, sample)
            self.assertEqual(hashlib.sha256(sample.encode()).hexdigest(), summary['sample_json_sha256'])
            sha_file = (tmp / 'out' / 'amostra-cega' / 'amostra-cega-qa1.sha256').read_text(encoding='utf-8')
            self.assertIn(summary['sample_csv_sha256'], sha_file)


if __name__ == '__main__':
    unittest.main()
