import unittest

import iff_reclassificacao as mod

PROGRAMA = """# Programa de teste

## 1. Mecânica
- Cinemática
  - Movimento uniforme (MU)
  - Velocidade e aceleração
- Dinâmica
  - Leis de Newton

## 2. Astronomia
- Sistema Solar
- Fenômenos astronômicos e calendários

Observação: texto livre que não é item.
"""


def item(qid, statement, images=None, status='IMPORTED'):
    return {
        'id': qid, 'exam_name': 'IFF - Processo Seletivo 2020 - Cursos Técnicos', 'exam_year': 2020, 'status': status,
        'subject': 'Ciências Naturais', 'topic': 'Tema antigo', 'subtopic': None, 'subsubtopic': None,
        'statement_text': statement, 'alternatives': [{'text': 'a'}, {'text': 'b'}], 'image_urls': images or [],
        'raw_payload': {'numero': 21}, 'competencias': ['INTEGRADO | Tema 9 | X'],
    }


def hyp(qid, disciplina='FISICA', area='Mecânica', topico='Cinemática', sub='', conf='alta', ev='velocidade média', motivo=''):
    return {'question_id': qid, 'disciplina': disciplina, 'area': area if disciplina == 'FISICA' else '',
            'topico': topico if disciplina == 'FISICA' else '', 'subtopico_sugerido': sub, 'confianca': conf if disciplina == 'FISICA' else '',
            'evidencia': ev if disciplina == 'FISICA' else '', 'motivo': motivo, 'voto_ordem_1': '', 'voto_ordem_2': ''}


class CatalogoTest(unittest.TestCase):
    def test_le_tres_niveis_e_itens_sem_subnivel(self):
        cat = mod.parse_programa(PROGRAMA)
        self.assertEqual(len(cat), 5)
        self.assertIn({'area': 'Mecânica', 'topico': 'Dinâmica', 'subtopico': 'Leis de Newton', 'linha': 8}, cat)
        astro = [c for c in cat if c['area'] == 'Astronomia']
        self.assertEqual([c['subtopico'] for c in astro], ['', ''])
        self.assertFalse(any('Observação' in c['topico'] for c in cat))

    def test_mapeia_para_hierarquia_do_banco(self):
        rows = mod.catalog_rows(mod.parse_programa(PROGRAMA))
        mu = next(r for r in rows if r['subtopico'] == 'Movimento uniforme (MU)')
        # Decisão do usuário: Física é tópico de Ciências Naturais; o item mais fino fica fora do banco.
        self.assertEqual((mu['banco_subject'], mu['banco_topic'], mu['banco_subtopic'], mu['banco_subsubtopic']),
                         ('Ciências Naturais', 'Física', 'Mecânica', 'Cinemática'))
        self.assertEqual(mu['item_fino_fora_do_banco'], 'Movimento uniforme (MU)')
        self.assertEqual(mu['confianca'], 'alta')
        self.assertTrue(mu['fonte'].startswith('programa enviado pelo usuário 19/12/2026'))
        sol = next(r for r in rows if r['topico'] == 'Sistema Solar')
        self.assertEqual((sol['banco_topic'], sol['banco_subtopic'], sol['banco_subsubtopic'], sol['item_fino_fora_do_banco']),
                         ('Física', 'Astronomia', 'Sistema Solar', ''))


class RevisaoTest(unittest.TestCase):
    def setUp(self):
        self.cat = mod.parse_programa(PROGRAMA)

    def build(self, items, hyps, programa_da_edicao=False):
        export = {'total': len(items), 'items': items}
        return mod.build_review(self.cat, export, {h['question_id']: h for h in hyps}, programa_da_edicao)

    def test_rejeita_topico_fora_do_catalogo(self):
        with self.assertRaisesRegex(mod.ValidationError, 'fora do catálogo'):
            self.build([item('q1', 'calcule a velocidade média')], [hyp('q1', topico='Óptica')])

    def test_rejeita_subtopico_de_outro_topico(self):
        with self.assertRaisesRegex(mod.ValidationError, 'não pertence'):
            self.build([item('q1', 'calcule a velocidade média')], [hyp('q1', sub='Leis de Newton')])

    def test_rejeita_evidencia_que_nao_esta_no_enunciado(self):
        with self.assertRaisesRegex(mod.ValidationError, 'evidência'):
            self.build([item('q1', 'calcule a aceleração')], [hyp('q1')])

    def test_exige_hipotese_para_toda_questao(self):
        with self.assertRaisesRegex(mod.ValidationError, 'sem hipótese'):
            self.build([item('q1', 'velocidade média'), item('q2', 'x')], [hyp('q1')])

    def test_exportacao_incompleta_nao_reconcilia(self):
        with self.assertRaisesRegex(mod.ValidationError, 'incompleta'):
            mod.build_review(self.cat, {'total': 2, 'items': [item('q1', 'velocidade média')]}, {'q1': hyp('q1')})

    def test_regras_de_aceite(self):
        items = [
            item('ok', 'calcule a velocidade média'),
            item('img', 'calcule a velocidade média', images=['https://x/y.png']),
            item('media', 'calcule a velocidade média'),
            item('amb', 'densidade da água'),
            item('bio', 'célula animal'),
        ]
        hyps = [hyp('ok', sub='Velocidade e aceleração'), hyp('img'), hyp('media', conf='media', motivo='ambiguidade entre A e B'),
                hyp('amb', disciplina='AMBIGUA', motivo='disciplina ambígua'), hyp('bio', disciplina='OUTRA')]
        rows = {r['id']: r for r in self.build(items, hyps, programa_da_edicao=True)['rows']}
        self.assertEqual(rows['ok']['status'], 'aceita')
        self.assertTrue(rows['ok']['subtopico_status'].startswith('pendente'))  # sem votação do modelo local
        self.assertEqual(rows['img']['status'], 'revisão humana')
        self.assertIn('imagem', rows['img']['motivo'])
        self.assertEqual(rows['media']['status'], 'revisão humana')
        self.assertIn('ambiguidade', rows['media']['motivo'])
        self.assertEqual(rows['amb']['status'], 'revisão humana')
        self.assertEqual(rows['bio']['status'], 'fora do escopo (outra disciplina)')

    def test_programa_de_outra_modalidade_manda_tudo_para_revisao(self):
        result = self.build([item('ok', 'calcule a velocidade média'), item('bio', 'célula')], [hyp('ok'), hyp('bio', disciplina='OUTRA')])
        rows = {r['id']: r for r in result['rows']}
        self.assertEqual(rows['ok']['status'], 'revisão humana')
        self.assertEqual(rows['ok']['status_se_programa_aprovado'], 'aceita')
        self.assertIn('SUBSEQUENTE', rows['ok']['motivo'])
        self.assertTrue(result['counts']['reconcilia'])
        self.assertEqual(result['counts']['total_com_status'], 2)

    def test_decisao_do_usuario_aceita_programa_unico_e_gera_plano_so_das_aceitas(self):
        items = [item('ok', 'calcule a velocidade média'), item('img', 'calcule a velocidade média', images=['https://x/y.png']),
                 item('bio', 'célula')]
        items[0]['content_hash'] = 'h-ok'
        hyps = [hyp('ok', sub='Velocidade e aceleração'), hyp('img'), hyp('bio', disciplina='OUTRA')]
        export = {'total': 3, 'items': items}
        review = mod.build_review(self.cat, export, {h['question_id']: h for h in hyps})  # padrão: programa único aprovado
        rows = {r['id']: r for r in review['rows']}
        self.assertEqual(rows['ok']['status'], 'aceita')
        self.assertEqual(rows['ok']['nova_sugestao'], 'Ciências Naturais > Física > Mecânica > Cinemática')
        self.assertEqual(rows['ok']['item_fino_hipotese'], 'Velocidade e aceleração')
        self.assertIn('decisão do usuário 19/12/2026', rows['ok']['fonte_programa'])
        plan = mod.application_plan(review['rows'], export)
        self.assertEqual([c['id'] for c in plan['changes']], ['ok'])
        change = plan['changes'][0]
        self.assertEqual(change['expected'], {'subject': 'Ciências Naturais', 'topic': 'Tema antigo', 'subtopic': None,
                                              'subsubtopic': None, 'contentHash': 'h-ok'})
        self.assertEqual(change['proposed']['taxonomyPath'], ['Ciências Naturais', 'Física', 'Mecânica', 'Cinemática'])
        self.assertEqual(len(plan['sha256']), 64)

    def test_subtopico_so_aceito_com_votos_iguais_nas_duas_ordens(self):
        h = hyp('ok', sub='Velocidade e aceleração')
        h.update(voto_ordem_1='Velocidade e aceleração', voto_ordem_2='Velocidade e aceleração')
        rows = self.build([item('ok', 'calcule a velocidade média')], [h], programa_da_edicao=True)['rows']
        self.assertEqual(rows[0]['subtopico_status'], 'aceita')
        h.update(voto_ordem_2='Movimento uniforme (MU)')
        rows = self.build([item('ok', 'calcule a velocidade média')], [h], programa_da_edicao=True)['rows']
        self.assertTrue(rows[0]['subtopico_status'].startswith('pendente'))

    def test_amostra_cega_sem_sugestao_e_com_hash_estavel(self):
        items = [item('ok', 'calcule a velocidade média'), item('bio', 'célula')]
        export = {'total': 2, 'items': items}
        hyps = {'ok': hyp('ok'), 'bio': hyp('bio', disciplina='OUTRA')}
        sample, digest = mod.blind_sample(export, hyps)
        self.assertEqual([s['id'] for s in sample], ['ok'])
        self.assertNotIn('topic', sample[0])
        self.assertNotIn('area', sample[0])
        self.assertEqual(digest, mod.blind_sample(export, hyps)[1])
        self.assertEqual(len(digest), 64)


if __name__ == '__main__':
    unittest.main()
