import csv, os, unittest
from escala_lib import SPEC
import atualizacao_posv8 as a

@unittest.skipUnless(os.path.exists(a.OUT) and os.path.exists(a.BASE), 'sem dados privados')
class AtualizacaoPosV8(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out = a.rd(a.OUT); cls.base = a.rd(a.BASE); cls.prop = {r['id']: r for r in a.rd(a.PROPOSTA)}
    def test_ids_unicos(self):
        ids = [r['id'] for r in self.out]; self.assertEqual(len(ids), len(set(ids)))
    def test_nenhuma_nao_processado_sobra(self):
        upd = {r['id']: r for r in self.out}
        for b in self.base:
            if b['decisao_topico'] != 'nao_processado': continue
            d = (upd.get(b['id']) or self.prop.get(b['id']) or {}).get('decisao')
            self.assertIn(d, a.DECISOES, f"{b['id']} sem decisão final")
        self.assertFalse([r for r in self.out if r['decisao'] == 'nao_processado'])
    def test_decisao_valida_e_motivo_obrigatorio(self):
        for r in self.out:
            self.assertIn(r['decisao'], a.DECISOES)
            if r['decisao'] != 'aceito': self.assertTrue(r['motivo'].strip(), r['id'])
    def test_aceitos_pendente_qa_e_regra_a_c(self):
        for r in self.out:
            if r['decisao'] != 'aceito': continue
            self.assertEqual(r['status_qa'], 'pendente_qa'); self.assertTrue(r['linha_edital'] and r['materia_edital'])
            if r['concordancia'] == 'a+c':  # regra QA 2 v8: só confiança alta e QC com uma única linha
                self.assertEqual(r['confianca'].strip().lower(), 'alta'); self.assertEqual(len(r['fonte_qc_linha'].split(' ; ')), 1)
    def test_contagens_batem(self):
        total = 0
        for row in a.rd(os.path.join(SPEC, 'escala', 'atualizacao-posv8-contagens.csv')):
            total += int(row['total']); self.assertEqual(int(row['total']), sum(int(row[k]) for k in ('aceito', 'revisao_humana', 'imagem', 'idioma_misto')))
        self.assertEqual(total, len(self.out))
    def test_proposta_inteira_respeita_regra(self):
        for r in self.prop.values():
            if r['decisao'] == 'aceito' and r['concordancia'] == 'a+c':
                self.assertEqual(r['confianca'].strip().lower(), 'alta'); self.assertEqual(len(r['fonte_qc_linha'].split(' ; ')), 1)
if __name__ == '__main__': unittest.main()
