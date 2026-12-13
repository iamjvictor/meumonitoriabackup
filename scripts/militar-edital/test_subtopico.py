import os, stat, unittest
import subtopico_modelo as s

@unittest.skipUnless(all(os.path.exists(s.p_out(e)) for e in s.ESCOLAS), 'saídas do modelo ainda não geradas')
class Subtopico(unittest.TestCase):
    def test_cobertura_ids_e_candidatos(self):
        for e in s.ESCOLAS:
            ent = s.rd(s.entrada_csv(e)); out = s.rd(s.p_out(e))
            self.assertEqual([r['id'] for r in out], [r['id'] for r in ent], e)            # todo id, mesma ordem, sem repetição
            cand = {r['id']: {c['chave'] for c in s.candidatos(r['candidatos'])} for r in ent}
            for r in out:
                if r['subtopico']: self.assertIn(r['subtopico'], cand[r['id']], e); self.assertEqual(r['confianca'], 'alta')
                else: self.assertEqual(r['confianca'], '')
            self.assertEqual(stat.S_IMODE(os.stat(s.p_out(e)).st_mode), 0o600)
    def test_so_aceita_quando_as_duas_ordens_concordam(self):
        import json
        for e in s.ESCOLAS:
            raw = {json.loads(l)['id']: json.loads(l) for l in open(s.p_raw(e))}
            for r in s.rd(s.p_out(e)):
                d = raw[r['id']]
                if r['subtopico']: self.assertEqual(d['escolha_ordem1'], d['escolha_ordem2']); self.assertEqual(d['escolha_ordem1'], r['subtopico'])
    def test_sem_enunciado_nas_saidas(self):
        for e in s.ESCOLAS: self.assertEqual(open(s.p_out(e), encoding='utf-8-sig').readline().strip(), 'id;subtopico;confianca')
if __name__ == '__main__': unittest.main()
