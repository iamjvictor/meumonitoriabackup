import os, unittest
import atualizacao_r4 as a

@unittest.skipUnless(os.path.exists(a.OUT) and os.path.exists(a.IDS), 'rodada 4 ainda não classificada')
class R4(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.ids = [r['id'] for r in a.rd(a.IDS)]; cls.out = a.rd(a.OUT)
    def test_cobre_todos_os_ids_sem_repetir(self):
        got = [r['id'] for r in self.out]; self.assertEqual(len(got), len(set(got))); self.assertEqual(set(got), set(self.ids))
    def test_decisao_valida_motivo_e_pendente_qa(self):
        for r in self.out:
            self.assertIn(r['decisao'], a.DEC)
            if r['decisao'] != 'aceito': self.assertTrue(r['motivo'].strip(), r['id'])
            else:
                self.assertEqual(r['status_qa'], 'pendente_qa'); self.assertTrue(r['linha_edital'])
                if r['concordancia'] == 'a+c': self.assertEqual(r['confianca'].strip().lower(), 'alta'); self.assertEqual(len(r['fonte_qc_linha'].split(' ; ')), 1)
    def test_amostra_cega_estratificada(self):
        am = a.rd(a.AMOSTRA); acc = {r['id'] for r in self.out if r['decisao'] == 'aceito'}
        self.assertEqual(len(am), min(50, len(acc))); self.assertEqual(set(am[0].keys()) if am else {'id', 'escola'}, {'id', 'escola'})
        self.assertTrue(all(r['id'] in acc for r in am)); self.assertEqual(len({r['id'] for r in am}), len(am))
if __name__ == '__main__': unittest.main()
