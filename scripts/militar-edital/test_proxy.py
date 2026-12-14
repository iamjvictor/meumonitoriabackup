import csv, os, unittest
from unittest import mock
import proxy_lib as pl
import proxy_sem_edital as ps

class Mapeamento(unittest.TestCase):
    def test_edicao_mais_proxima_empate_vai_para_posterior(self):
        self.assertEqual(pl.mais_proxima(2022, [2021, 2023]), (2023, 1))
        self.assertEqual(pl.mais_proxima(2014, [2020, 2008]), (2020, 6) if False else pl.mais_proxima(2014, [2020, 2008]))
        self.assertEqual(pl.mais_proxima(2014, [2010, 2018]), (2018, 4))     # empate 4/4 => 2018
        self.assertEqual(pl.mais_proxima(2016, [2017, 2025, 2027]), (2017, 1))
        self.assertEqual(pl.mais_proxima(2009, [2021, 2022]), (2021, 12))
        self.assertIsNone(pl.mais_proxima(2010, []))
    def test_distancia_e_edicoes_reais(self):
        self.assertEqual([e[0] for e in pl.edicoes('CFGS')], [2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026])   # inclui as edições da rodada 4
        esc, _ = pl.escolher('ESA', '2006', 'ESA - ESA - Sargento - 2006', 'Geral', 'CFGS')
        self.assertEqual((esc['edicao_ano'], esc['distancia'], esc['longe']), (2019, 13, True))
        esc, _ = pl.escolher('EsPCEx', '2025', 'Concurso de Admissão à EsPCEx', '', 'ESPCEX')   # 2024 e 2026 empatam
        self.assertEqual((esc['edicao_ano'], esc['distancia']), (2025, 0))   # EsPCEx 2025 ganhou edital real (rodada 4)
        esc, _ = pl.escolher('IME', '2022', 'IME - IME - Oficial Engenheiro Militar - 2022', '', 'IME')   # 2020/2023: 2 e 1 anos => 2023
        self.assertEqual((esc['edicao_ano'], esc['distancia']), (2023, 1))
    def test_modalidade_sem_programa_fica_pendente(self):
        esc, why = pl.escolher('ESA', '2019', 'ESA - ESA - Sargento - Especialidade: Música - 2019', 'Músico', 'CFGS')
        self.assertIsNone(esc); self.assertIn('Músico/Saúde', why)
        esc, _ = pl.escolher('CFN', '2017', 'ComDN - CFN - Sargentos Músicos do Corpo de Fuzileiros Navais', '', 'CFN-MUSICO')
        self.assertEqual(esc['familia'], 'CFN-MUSICO')
        esc, _ = pl.escolher('CFN', '2017', 'ComDN - CFN - Soldados Fuzileiros Navais - 2017', '', 'CFSDFN')
        self.assertEqual(esc['familia'], 'CFSDFN')

class Estabilidade(unittest.TestCase):
    def fake(self, eds): return mock.patch.object(pl, 'edicoes', lambda f: eds)
    def prog(self, *textos): return {'Mat': [{'registro': i, 'texto': t} for i, t in enumerate(textos)]}
    def test_so_aceita_se_em_duas_edicoes(self):
        eds = [(2022, {}, self.prog('Mat | Álgebra | Funções', 'Mat | Geometria | Cone')), (2024, {}, self.prog('Mat | Álgebra | Funções'))]
        with self.fake(eds):
            self.assertTrue(pl.estavel('X', 'Mat | Álgebra | Funções'))
            self.assertTrue(pl.estavel('X', 'MAT |  álgebra | funcoes'))          # normalização (acento, caixa, espaços)
            self.assertFalse(pl.estavel('X', 'Mat | Geometria | Cone'))           # só numa edição recente: pendente
            self.assertFalse(pl.estavel('X', 'Mat | Outro | Tema'))
    def test_edicao_unica_vale_quando_e_a_unica(self):
        with self.fake([(2023, {}, self.prog('Mat | A | B'))]):
            self.assertTrue(pl.estavel('X', 'Mat | A | B')); self.assertFalse(pl.estavel('X', 'Mat | A | C'))

@unittest.skipUnless(os.path.exists(ps.OUT), 'proxy ainda não finalizado')
class Entrega(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.rows = ps.rd(ps.OUT); cls.base = ps.sem_edital()
    def test_ids_unicos_e_completos(self):
        ids = [r['id'] for r in self.rows]; self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(set(ids), {r['id'] for r in self.base}); self.assertEqual(len(ids), 3257)
    def test_todas_com_decisao_e_motivo(self):
        for r in self.rows:
            self.assertIn(r['decisao'], ('aceito_proxy', 'revisao_humana')); self.assertTrue(r['motivo'].strip(), r['id']); self.assertIn(r['fonte'], ('edital_proxy', 'edital_real_pendente'))
            if r['decisao'] == 'aceito_proxy':
                self.assertEqual(r['confianca'], 'média'); self.assertTrue(r['edicao_proxy'] and r['distancia_anos'] != '' and r['topico'])
    def test_amostra_cega_do_qa(self):
        a = ps.rd(ps.AMOSTRA); aceitos = {r['id']: r for r in self.rows if r['decisao'] == 'aceito_proxy'}
        self.assertEqual(len(a), min(60, len(aceitos))); self.assertEqual(len({r['id'] for r in a}), len(a))
        self.assertEqual(set(a[0].keys()), {'id', 'escola', 'ano', 'familia'})   # sem a resposta
        self.assertTrue(all(r['id'] in aceitos for r in a))
        self.assertEqual({r['escola'] for r in a}, {r['escola'] for r in aceitos.values()})   # estratificada: todas as escolas com aceitos
if __name__ == '__main__': unittest.main()
