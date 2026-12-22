"""Testes unitários do validador de decisões e da montagem do plano (sem banco, sem rede).
Uso: uv run --no-project --with pymupdf --with pillow python -m unittest scripts/iff-reextracao-figuras/test_montar_validar.py"""
import copy, os, re, sys, unittest
sys.path.insert(0, os.path.dirname(__file__))
from validar_decisoes import validar
from montar import build_after, content_hash, fingerprint, plan_digest, reorder

ANO = 2014
PAG = 120


def prod_item(n, urls=()):
    return {'id': f'id-{n}', 'provider_question_id': f'iff-{ANO}-{n:02d}', 'image_urls': list(urls), 'correct_answer': 'B'}


def ok(n, n_imgs=0):
    return {'pid': f'iff-{ANO}-{n:02d}', 'situacao': 'ok', 'defeitos': [], 'figuras_na_prova': n_imgs,
            'figuras': [{'origem': 'atual', 'indice': i, 'alternativa': None, 'descricao': 'fig'} for i in range(1, n_imgs + 1)]}


def corrigida(n, **kw):
    q = {'pid': f'iff-{ANO}-{n:02d}', 'situacao': 'corrigida', 'defeitos': ['sem_figura'], 'mudanca': 'inclui figura',
         'figuras_na_prova': 1,
         'figuras': [{'origem': 'recorte', 'pagina': PAG, 'bbox': [50, 100, 300, 250], 'alternativa': None, 'descricao': 'gráfico'}],
         'enunciado': 'Observe o gráfico.\n[[imagem:1]]\nQual é o valor?', 'alternativas': {L: f'{L} valor' for L in 'ABCDE'}}
    q.update(kw)
    return q


def base():
    prod = {f'iff-{ANO}-{n:02d}': prod_item(n) for n in range(1, 41)}
    dec = {'questoes': [ok(n) for n in range(1, 41)]}
    return prod, dec


class ValidarTest(unittest.TestCase):
    def test_lote_completo_valido(self):
        prod, dec = base()
        dec['questoes'][0] = corrigida(1)
        self.assertEqual(validar(ANO, dec, prod), [])

    def test_falta_e_repeticao(self):
        prod, dec = base()
        dec['questoes'][1] = ok(1)
        erros = validar(ANO, dec, prod)
        self.assertTrue(any('faltam' in e and 'iff-2014-02' in e and 'iff-2014-01' in e for e in erros))

    def test_ok_nao_pode_ter_defeito_nem_descartar_imagem(self):
        prod, dec = base()
        prod['iff-2014-03']['image_urls'] = ['u1', 'u2']
        dec['questoes'][2] = ok(3, 1)
        self.assertTrue(any('manter todas as imagens' in e for e in validar(ANO, dec, prod)))
        dec['questoes'][2] = dict(ok(3, 2), defeitos=['sem_figura'])
        self.assertTrue(any('ok não pode ter defeitos' in e for e in validar(ANO, dec, prod)))

    def test_alternativa_vazia_ou_mista(self):
        prod, dec = base()
        alts = {L: f'{L} valor' for L in 'ABCDE'}; alts['E'] = '  '
        dec['questoes'][0] = corrigida(1, alternativas=alts)
        self.assertTrue(any('alternativa E vazia' in e for e in validar(ANO, dec, prod)))
        alts = {L: f'{L} valor' for L in 'ABCDE'}; alts['A'] = 'texto [[imagem:1]]'
        dec['questoes'][0] = corrigida(1, enunciado='Qual figura?', alternativas=alts,
                                       figuras=[{'origem': 'recorte', 'pagina': PAG, 'bbox': [50, 100, 300, 250], 'alternativa': 'A', 'descricao': 'x'}])
        self.assertTrue(any('mistura texto e marcador' in e for e in validar(ANO, dec, prod)))

    def test_marcadores_devem_cobrir_todas_as_figuras(self):
        prod, dec = base()
        dec['questoes'][0] = corrigida(1, enunciado='Sem marcador.')
        self.assertTrue(any('marcadores' in e for e in validar(ANO, dec, prod)))

    def test_bbox_fora_da_pagina_e_pagina_de_outra_edicao(self):
        prod, dec = base()
        dec['questoes'][0] = corrigida(1, figuras=[{'origem': 'recorte', 'pagina': 5, 'bbox': [50, 100, 900, 250], 'alternativa': None, 'descricao': 'x'}])
        erros = validar(ANO, dec, prod)
        self.assertTrue(any('fora da edição' in e for e in erros))
        self.assertTrue(any('fora da página' in e for e in erros))

    def test_titulo_rodape_e_rotulo_azul(self):
        prod, dec = base()
        dec['questoes'][0] = corrigida(1, enunciado='QUESTÃO 1\n[[imagem:1]]\nQual é a escala')
        erros = validar(ANO, dec, prod, {'iff-2014-01': ['escala']})
        self.assertTrue(any('QUESTÃO N' in e for e in erros))
        self.assertTrue(any('rótulo azul' in e for e in erros))

    def test_revisao_humana_exige_motivo(self):
        prod, dec = base()
        dec['questoes'][0] = {'pid': 'iff-2014-01', 'situacao': 'revisao_humana', 'defeitos': ['ilegivel'], 'figuras': None}
        self.assertTrue(any('sem motivo' in e for e in validar(ANO, dec, prod)))


class MontarTest(unittest.TestCase):
    def decisao_alternativas(self):
        figs = [{'origem': 'recorte', 'pagina': PAG, 'bbox': [0, 0, 20, 20], 'alternativa': L, 'descricao': L} for L in 'BA'] + \
               [{'origem': 'atual', 'indice': 1, 'alternativa': None, 'descricao': 'enunciado'}]
        return {'figuras': figs, 'enunciado': 'Veja [[imagem:3]] e escolha.',
                'alternativas': {'A': '[[imagem:2]]', 'B': '[[imagem:1]]', 'C': 'c', 'D': 'd', 'E': 'e'}}

    def test_reorder_enunciado_primeiro_depois_alternativas(self):
        figs, en, alts = reorder(self.decisao_alternativas())
        self.assertEqual([f['descricao'] for f in figs], ['enunciado', 'A', 'B'])
        self.assertEqual(en, 'Veja [[imagem:1]] e escolha.')
        self.assertEqual((alts['A'], alts['B']), ('[[imagem:2]]', '[[imagem:3]]'))

    def test_build_after_mantem_gabarito_e_casa_img_com_urls(self):
        figs, en, alts = reorder(self.decisao_alternativas())
        x = prod_item(1, ['u-old'])
        after = build_after(x, {'figuras': figs, 'enunciado': en, 'alternativas': alts}, [{'url': u} for u in ('u-old', 'u-a', 'u-b')])
        self.assertEqual(after['correct_answer'], 'B')
        self.assertEqual(after['image_urls'], ['u-old', 'u-a', 'u-b'])
        self.assertEqual(len(re.findall(r'<img\b', after['statement_html'])), 3)
        self.assertEqual([a['text'] for a in after['alternatives']], ['Figura da alternativa A', 'Figura da alternativa B', 'c', 'd', 'e'])
        self.assertEqual([a['isCorrect'] for a in after['alternatives']], [False, True, False, False, False])
        self.assertNotIn('[[imagem', after['statement_text'])
        self.assertIn('alt="Alternativa B"', after['alternatives'][1]['html'])

    def test_html_escapa_texto(self):
        after = build_after(prod_item(1), {'figuras': [], 'enunciado': 'a < b & c', 'alternativas': {L: L for L in 'ABCDE'}}, [])
        self.assertEqual(after['statement_html'], '<p>a &lt; b &amp; c</p>')

    def test_hashes_iguais_ao_typescript(self):
        # Valores calculados com fix-iff-figures.ts e computeQuestionContentHash para o mesmo objeto.
        f = {'statement_html': '<p>Ângulo “α” &amp; 3/4\nlinha</p>', 'statement_text': 'Ângulo “α” & 3/4\n— ok\t',
             'alternatives': [{'providerId': None, 'label': 'A', 'text': 'π ≈ 3,14', 'isCorrect': True, 'html': '<p>π</p>'}],
             'image_urls': ['https://x/y.png'], 'correct_answer': 'A'}
        self.assertEqual(fingerprint(f), '437e4593e78b688c33cb1cdc73fd3396a078daabda5dd79822046a973cde7778')
        self.assertEqual(plan_digest([{'z': 1, 'a': {'b': None, 'a': [1.5, 'é']}}]), '9f6b8795c9a3937f5ec809c201aa9002b1d6c2842b8ed4fa11f82d6738bad3ed')
        self.assertEqual(content_hash('Matemática', None, f['statement_text'], f['alternatives'], 'A'),
                         'fa3cfda47b41a485cd94d7322bef0ccb7ddbcc32db19cd4c903f3f0f663588d0')

    def test_fingerprint_ignora_ordem_das_chaves(self):
        f = {'statement_html': 'h', 'statement_text': 't', 'alternatives': [{'label': 'A', 'text': 'x'}], 'image_urls': [], 'correct_answer': 'A'}
        g = copy.deepcopy(f); g['alternatives'] = [{'text': 'x', 'label': 'A'}]
        self.assertEqual(fingerprint(f), fingerprint(g))


if __name__ == '__main__':
    unittest.main()
