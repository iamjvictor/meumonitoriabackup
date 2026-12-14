import json, os, sys, tempfile, unittest, glob
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from escala_lib import *
import montar_proposta as mp

LINE_GRAM = 'Português | GRAMÁTICA | GRAMÁTICA | Vocabulário: sinonímia, antonímia, homonímia e aspectos semânticos dos vocábulos'
LINES = {10: LINE_GRAM, 11: 'Português | INTERPRETAÇÃO | Interpretação | Intelecção de textos literários e não literários'}
def ent(q, alts=('a', 'b')): return {'enunciado': q, 'alternativas': list(alts)}
def raw(**k):
    r = {'id': 'x', 'disciplina': 'Português', 'registro': 10, 'habilidade': '', 'idioma': {'en': 0.0, 'pt': 1.0}, 'erro': '', 'motivo_pre': '',
         'registro_b': 10, 'verificacao': {'cobra': 'SIM', 'conteudo_citado': 'sinônimo da palavra', 'justificativa': 'cobra sinonímia dos vocábulos'}}
    r.update(k); return r

class Guardas(unittest.TestCase):
    def test_fora_do_programa_constituicao(self):  # caso real: Constituição classificada em Gramática
        e = ent('Segundo a Constituição Federal, são direitos fundamentais do cidadão a liberdade e a igualdade. Assinale a correta.')
        # nenhuma linha cobre o conteúdo, nas duas ordens das opções => fora do programa
        self.assertEqual(decide(raw(registro=0, registro_b=0), e, LINES)[:2], ('abstencao', 'fora do programa: nenhuma linha cobre o conteúdo (duas ordens)'))
        # só uma das ordens escolhe linha => instável, não "fora do programa"
        self.assertEqual(decide(raw(registro=0, registro_b=10), e, LINES)[1], 'verificação: seleção instável (ordem invertida)')
    def test_modelo_insiste_em_gramatica_mas_verificacao_barra(self):
        e = ent('Segundo a Constituição Federal, são direitos fundamentais a liberdade e a igualdade.')
        r = raw(verificacao={'cobra': 'NAO', 'conteudo_citado': 'direitos fundamentais', 'justificativa': 'trata de direito constitucional'})
        self.assertEqual(decide(r, e, LINES)[:2], ('abstencao', 'verificação: a questão não cobra a linha'))
    def test_verificacao_sim_sem_citar_conteudo_da_linha(self):  # SIM mas justificativa não cita o conteúdo cobrado
        e = ent('Segundo a Constituição Federal, são direitos fundamentais a liberdade e a igualdade.')
        r = raw(verificacao={'cobra': 'SIM', 'conteudo_citado': 'direitos fundamentais', 'justificativa': 'a questão exige leitura atenta'})
        self.assertEqual(decide(r, e, LINES)[:2], ('abstencao', 'verificação: justificativa não cita o conteúdo cobrado'))
    def test_conteudo_citado_que_nao_esta_na_questao(self):
        e = ent('Segundo a Constituição Federal, são direitos fundamentais a liberdade e a igualdade.')
        r = raw(verificacao={'cobra': 'SIM', 'conteudo_citado': 'sinonímia', 'justificativa': 'cobra sinonímia dos vocábulos'})
        self.assertEqual(decide(r, e, LINES)[0], 'abstencao')
    def test_aceita_quando_cita_conteudo_da_questao_e_da_linha(self):
        e = ent('Assinale o sinônimo da palavra "efêmero" no texto.', ('transitório', 'eterno'))
        self.assertEqual(decide(raw(), e, LINES), ('analisado', '', 10))
    def test_selecao_instavel_ordem_invertida(self):
        e = ent('Assinale o sinônimo da palavra "efêmero" no texto.', ('transitório', 'eterno'))
        self.assertEqual(decide(raw(registro_b=11), e, LINES)[1], 'verificação: seleção instável (ordem invertida)')
        self.assertEqual(decide(raw(registro_b=0), e, LINES)[0], 'abstencao')
    def test_idioma_regra_e_misto(self):
        e = ent('Choose the synonym of "fast".')
        ing = dict(disciplina='Inglês', disciplina_origem='regra_idioma', idioma={'en': 0.98, 'pt': 0.0},
                   verificacao={'cobra': 'SIM', 'conteudo_citado': 'synonym of fast', 'justificativa': 'sinonímia dos vocábulos'})
        self.assertEqual(decide(raw(**ing), e, LINES)[0], 'analisado')               # regra: texto em inglês => Inglês
        self.assertEqual(decide(raw(**dict(ing, disciplina='Matemática', disciplina_origem='modelo')), e, LINES)[1], 'conflito de idioma')
        self.assertEqual(decide(raw(idioma={'en': 0.6, 'pt': 0.4}), e, LINES)[1], 'idioma misto')   # misto: sinaliza e abstém
        self.assertEqual(decide(raw(**dict(ing, disciplina_origem='regra_idioma', idioma={'en': 0.5, 'pt': 0.5})), e, LINES)[1], 'idioma misto')
        self.assertTrue(0 < LANG_MIXED < LANG_FORCE_EN <= 1)
    def test_imagem_erro_e_linha_fora_do_catalogo(self):
        e = ent('x')
        self.assertEqual(decide(raw(motivo_pre='imagem'), e, LINES)[1], 'imagem')
        self.assertEqual(decide(raw(erro='x'), e, LINES)[1], 'erro do modelo')
        self.assertEqual(decide(raw(registro=999), e, LINES)[1], 'linha fora do catálogo')
        self.assertEqual(decide(raw(disciplina='ABSTER'), e, LINES)[0], 'abstencao')

class Vinculo(unittest.TestCase):
    def test_program_for(self):
        r = lambda **k: dict(dict(estado='vinculado', escola='CN', especialidade='', edicao_edital='CPACN 2023'), **k)
        self.assertEqual(program_for(r())['edicao'], 'CPACN 2023 ')
        self.assertEqual(program_for(r(escola='ESA', edicao_edital='CA 2026 (CFGS 2027)', especialidade='Geral'))['especialidade'], 'Geral (todas as áreas)')
        self.assertIsNone(program_for(r(escola='ESA', edicao_edital='CA 2026 (CFGS 2027)', especialidade='Músico')))
        for estado in ('sem edital do ano', 'ambíguo', 'pendente: sem caderno', 'ambíguo por item'):
            self.assertIsNone(program_for(r(estado=estado)))
        self.assertEqual(program_for(r(escola='ITA', edicao_edital='ITA 2026'))['csv'], 'ita.csv')
        self.assertIsNone(program_for(r(escola='EEAR', edicao_edital='EAGS-B 2017')))   # sem catálogo da edição
        self.assertEqual(program_for(r(escola='EEAR', edicao_edital='CFS 2/2021'))['edicao'], 'IE/EA CFS 2/2021')
        p = program_for(r(escola='EEAR', edicao_edital='EAGS 2022', especialidade='Radiologia'))
        self.assertEqual((p['csv'], p['esp_prova']), ('aeronautica.csv', 'Radiologia'))
    def test_cfs_ingles_por_nivel_e_cpacn_e_ita(self):
        r = lambda **k: dict(dict(estado='vinculado', escola='EEAR', especialidade='Mecânica', edicao_edital='CFS 1/2024'), **k)
        rows = read_csv('aeronautica.csv')
        for esp, nivel in (('Mecânica', 'basico'), ('Controle de Tráfego Aéreo – BCT', 'bct')):
            v = program_for(r(especialidade=esp)); self.assertEqual(v['ingles_nivel'], nivel)
            ing = build_program(rows, v)['Língua Inglesa']
            self.assertEqual(len(ing), 2)
            nomes = {x['registro']: [q['especialidade'] for q in rows if q['_registro'] == x['registro']][0] for x in ing}
            self.assertTrue(all(('intermediário' in e) == (nivel == 'bct') for e in nomes.values()))
        self.assertNotEqual(program_key(program_for(r())), program_key(program_for(r(especialidade='BCT'))))
        for ano in ('2024', '2025'):
            v = program_for(r(escola='CN', especialidade='', edicao_edital=f'CPACN {ano}'))
            self.assertIn('Inglês', build_program(read_csv(v['csv']), v)); self.assertIn('Língua Portuguesa', build_program(read_csv(v['csv']), v))
        self.assertIsNone(program_for(r(escola='ITA', especialidade='', edicao_edital='ITA 2014')))   # sem programa (ITA 2020/2021 ganharam programa na rodada 4)
        for ano in ('2020', '2021'): self.assertIsNotNone(program_for(r(escola='ITA', especialidade='', edicao_edital=f'ITA {ano}')))
        self.assertIsNotNone(program_for(r(escola='ITA', especialidade='', edicao_edital='ITA 2027')))
    def test_lotes_so_de_questoes_vinculadas(self):
        d = os.path.join(SPEC, 'escala'); lotes = sorted(glob.glob(os.path.join(d, 'lote-*-entrada.jsonl')))
        if not lotes or not os.path.exists(VINCULO_CSV): self.skipTest('sem lotes/vínculo')
        vin = load_vinculo()
        for p in lotes:
            for l in open(p):
                e = json.loads(l); row = vin[e['id']]
                self.assertEqual(row['estado'], 'vinculado'); self.assertIsNotNone(program_for(row))

class Proposta(unittest.TestCase):
    """Integração sobre os lotes reais (se já gerados): caminho literal no CSV do edital, IDs únicos, métricas."""
    def test_lotes_gerados(self):
        d = os.path.join(SPEC, 'escala'); lotes = sorted(glob.glob(os.path.join(d, 'lote-*-bruto.jsonl')))
        if not lotes: self.skipTest('sem lotes')
        seen = set(); refeitos = set()
        rp = os.path.join(d, 'entrada-pos-v8-eear-ingles.csv')  # ids reprocessados de propósito (preparar_lote --refazer): o lote mais novo vence na consolidação
        if os.path.exists(rp): refeitos = {l.split(';')[0] for l in open(rp, encoding='utf-8-sig').read().splitlines()[1:]}
        for p in sorted(lotes, key=lambda x: int(os.path.basename(x).split('-')[1])):
            n = os.path.basename(p).split('-')[1]; out, ent_ = mp.build(n)
            for r in out:
                if r['id'] not in refeitos: self.assertNotIn(r['id'], seen)
                seen.add(r['id'])
                self.assertIn(r['estado'], ('analisado', 'abstencao'))
                if r['estado'] == 'analisado':
                    fname, reg = r['linha_edital'].split(':'); c = mp.read_csv_at(SPEC, fname)[int(reg) - 2]
                    self.assertEqual((c['disciplina'], c['topico'], c['subtopico'], c['materia']), (r['materia_edital'], r['topico_edital'], r['subtopico_edital'], r['materia_agrupador_edital']))
                    self.assertTrue(r['confianca']); self.assertEqual(r['motivo'], '')
                else:
                    self.assertTrue(r['motivo']); self.assertEqual(r['linha_edital'], '')
            m = mp.metrics(out, ent_); self.assertEqual(m['total'], len(out)); self.assertLessEqual(m['total'], 200)
    def test_catalogo_so_do_edital(self):
        p = os.path.join(SPEC, 'escala', 'catalogo-escala.json')
        if not os.path.exists(p): self.skipTest('sem catálogo')
        for key, discs in json.load(open(p)).items():
            fname, ed, esp = key.split('|')[:3]; rows = mp.read_csv_at(SPEC, fname)
            for disc, lines in discs.items():
                self.assertLessEqual(len(lines), 120)  # CFOAV 2023 Matemática tem 114 linhas
                for l in lines:
                    r = rows[l['registro'] - 2]; self.assertTrue(r['edicao'].startswith(ed)); self.assertTrue(r['especialidade'] == esp or disc.startswith('Específica: ') or r['especialidade'].startswith('Sargento (CFS): Língua Inglesa'))  # Inglês do CFS por nível; self.assertTrue(r['disciplina'] == disc or disc.startswith('Específica: '))
                    self.assertEqual(l['texto'], line_text(r))
class EdicoesV8(unittest.TestCase):
    def test_program_for_edicoes_novas_da_v8(self):
        r = lambda esc, ed, esp='': dict(estado='vinculado', escola=esc, edicao_edital=ed, especialidade=esp)
        casos = [(r('CIAGA', 'PS EFOMM 2020'), 'marinha-exercito.csv', 'PS EFOMM/2020'), (r('CIAGA', 'PS EFOMM 2027'), 'marinha-exercito.csv', 'PS EFOMM/2027'),
                 (r('CFN', 'C-FSD-FN 2026'), 'marinha-exercito.csv', 'C-FSD-FN Turmas I e II/2026'), (r('CN', 'CPACN 2019'), 'marinha.csv', 'CPACN 2019 '),
                 (r('CN', 'CPACN 2026'), 'marinha-exercito.csv', 'CPACN 2026 '), (r('ESA', 'CA 2021 (CFGS 2022)', 'Geral'), 'exercito.csv', 'CFGS 2022-2023 (CA 2021'),
                 (r('ESA', 'CA 2024 (CFGS 2025)', 'Geral'), 'exercito.csv', 'CA 2024 / Matrícula CFGS 2025-2026'), (r('EsPCEx', 'CA EsPCEx 2023/24'), 'exercito.csv', 'EsPCEx 2023 '),
                 (r('EPCAR', 'CPCAR 2019'), 'aeronautica.csv', 'IE/EA CPCAR 2019')]
        for row, csv_, pre in casos:
            p = program_for(row); self.assertIsNotNone(p, row['edicao_edital']); self.assertEqual(p['csv'], csv_); self.assertTrue(p['edicao'].startswith(pre) or pre.startswith(p['edicao']), (p['edicao'], pre))
        self.assertIsNone(program_for(r('ESA', 'CA 2024 (CFGS 2025)', 'Músico')))      # programa próprio de música: fora desta fase
        self.assertIsNone(program_for(r('EAM', 'CPAEAM 2022')))                         # edição sem catálogo (LACUNA): nunca inventa
        self.assertIsNotNone(program_for(r('CIAGA', 'PS EFOMM 2023')))   # rodada 4
        self.assertIsNone(program_for(dict(r('CIAGA', 'PS EFOMM 2020'), estado='ambíguo')))
    def test_programa_de_edicoes_novas_nao_e_vazio(self):
        p = program_for(dict(estado='vinculado', escola='CIAGA', edicao_edital='PS EFOMM 2020', especialidade=''))
        prog = build_program(read_csv(p['csv']), p); self.assertTrue(prog); self.assertTrue(all(x['registro'] >= 2 for xs in prog.values() for x in xs))

class Aeronautica(unittest.TestCase):
    def test_eags_especifica_renomeia_disciplina(self):
        rows = [dict(edicao='EAGS 2022', especialidade='Comum (todas)', disciplina='Língua Portuguesa', materia='Gramática', topico='x', subtopico='', _registro=2),
                dict(edicao='EAGS 2022', especialidade='RADIOLOGIA - SRD', disciplina='Conhecimentos Especializados', materia='Física das radiações', topico='y', subtopico='', _registro=3),
                dict(edicao='EAGS 2022', especialidade='ENFERMAGEM – SEF', disciplina='Conhecimentos Especializados', materia='Anatomia', topico='z', subtopico='', _registro=4)]
        v = dict(csv='aeronautica.csv', edicao='EAGS 2022', especialidade='Comum (todas)', esp_prova='Radiologia')
        prog = build_program(rows, v)
        self.assertEqual(sorted(prog), ['Específica: Radiologia', 'Língua Portuguesa'])
        self.assertEqual([x['registro'] for x in prog['Específica: Radiologia']], [3])   # nunca linhas de outra especialidade
        self.assertTrue(program_key(v).endswith('|Radiologia'))
if __name__ == '__main__': unittest.main()
