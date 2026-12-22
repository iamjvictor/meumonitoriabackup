import os, sys, unittest
sys.path.insert(0, os.path.dirname(__file__))
from montar_fase2 import alt_html, statement_html


class Destaques(unittest.TestCase):
    def test_alternativa_sublinha_e_tira_marcador(self):
        h, t = alt_html('Somente quando precisamos usá-la (linha 7) [sublinhado: “la”]')
        self.assertEqual(t, 'la')
        self.assertEqual(h, '<p>Somente quando precisamos usá-<u>la</u> (linha 7)</p>')

    def test_alternativa_respeita_limite_de_palavra(self):
        h, _ = alt_html('os programas, mas todo o efeito [sublinhado: “mas”]')
        self.assertEqual(h, '<p>os programas, <u>mas</u> todo o efeito</p>')

    def test_enunciado_um_termo_ultima_ocorrencia_e_marcador_mantido(self):
        h, t = statement_html('Eles foram.\n\n“Eles agiram”.\nA palavra (“Eles”) se refere a')
        self.assertEqual(t, ['Eles'])
        self.assertEqual(h, '<p>Eles foram.<br><br>“<u>Eles</u> agiram”.<br>A palavra (“Eles”) se refere a</p>')

    def test_enunciado_varios_termos_em_ordem(self):
        h, t = statement_html('recurso para a coesão. "era para você, existir com você, vemos com eles, existe em você", as destacadas (“para”, “com” e “em”)')
        self.assertEqual(t, ['para', 'com', 'em'])
        self.assertIn('era <u>para</u> você, existir <u>com</u> você, vemos com eles, existe <u>em</u> você', h)
        self.assertIn('recurso para a coesão', h)

    def test_alternativa_com_contexto_sublinha_a_ocorrencia_indicada(self):
        h, t = alt_html('“o carro que se autodirige, os óculos que enxergam” [sublinhado: “que”, em “o carro que se autodirige”]')
        self.assertEqual(t, 'que')
        self.assertEqual(h, '<p>“o carro <u>que</u> se autodirige, os óculos que enxergam”</p>')

    def test_termo_ausente_falha(self):
        with self.assertRaises(SystemExit):
            alt_html('texto sem o termo [sublinhado: “isso”]')


if __name__ == '__main__':
    unittest.main()
