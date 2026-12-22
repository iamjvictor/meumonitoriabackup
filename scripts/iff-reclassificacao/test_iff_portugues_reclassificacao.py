import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import iff_portugues_reclassificacao as mod

SPEC = """# Especificação

## Lista original do usuário

Apostila 1: Efeitos de sentido | Funções/Tipos da linguagem | Figuras de linguagem | Tipologia e gêneros textuais | Variações linguísticas
Apostila 2: Classes de palavras | Formação de palavras | Acentuação gráfica | Hifenização | Relações semânticas das conjunções
Apostila 3: Revisão gêneros e tipos textuais | Intertextualidade/ Vozes do texto | Termos da oração
Apostila 4: Informação principal/secundária | Concordância verbal e nominal

## Catálogo
1. **Estudos do texto** (Apostila 1): Efeitos de sentido; Funções/Tipos da linguagem; Figuras de linguagem; Tipologia e gêneros textuais; Variações linguísticas
2. **Sintaxe e relações semânticas das conjunções** (Apostila 2): Classes de palavras; Formação de palavras; Acentuação gráfica; Hifenização; Relações semânticas das conjunções
3. **Vozes do texto / sintaxe** (Apostila 3): Revisão gêneros e tipos textuais; Intertextualidade/Vozes do texto; Termos da oração
4. **Concordância verbal e nominal** (Apostila 4): Informação principal/secundária; Concordância verbal e nominal
"""

YEARS = [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2023]
CODES = ['ES', 'FL', 'FG', 'TG', 'VL', 'CP', 'FP', 'AC', 'HF', 'RC', 'IV', 'TO', 'IP', 'CV']


def make_export():
    items = []
    for year in YEARS:
        for num in range(1, 11):
            qid = f'{year}-{num:02d}-id'
            items.append({
                'id': qid,
                'exam_name': f'IFF - Processo Seletivo {year} - Cursos Técnicos',
                'exam_year': str(year),
                'status': 'REJECTED' if (year, num) == (2016, 10) else 'IMPORTED',
                'subject': 'Língua Portuguesa',
                'topic': 'Tema antigo.',
                'subtopic': None,
                'subsubtopic': None,
                'statement_text': f'Texto de apoio {year} {num}.\nComando da questão número {num} do ano {year}:',
                'alternatives': [{'label': 'A', 'text': f'alternativa literal {year}-{num}', 'isCorrect': True}],
                'correct_answer': 'A',
                'image_urls': [],
                'raw_payload': {'numero': num},
                'content_hash': f'hash-{qid}',
            })
    others = [
        {'exam_year': str(y), 'numero': n, 'subject': 'Matemática'} for y in YEARS for n in range(11, 41)
    ]
    return {'total': 120, 'items': items, 'otherSubjects': others, 'iffBySubjectStatus': []}


def decision_lines(overrides=None):
    overrides = overrides or {}
    lines = []
    i = 0
    for year in YEARS:
        for num in range(1, 11):
            key = f'{year}-Q{num:02d}'
            code = CODES[i % len(CODES)]
            aprox = i % 5 == 0
            just = f'Justificativa individual da questão {key}: o comando pede o conteúdo do item {code}.'
            if aprox:
                just += ' Aproximação: conteúdo fora da lista, item mais próximo.'
            entry = [key, code, aprox, f'Comando da questão número {num} do ano {year}', just]
            if key in overrides:
                entry = overrides[key](entry)
            if entry is not None:
                lines.append(entry)
            i += 1
    return lines


def write_case(tmp: Path, overrides=None):
    (tmp / 'spec.md').write_text(SPEC, encoding='utf-8')
    (tmp / 'export.json').write_text(json.dumps(make_export(), ensure_ascii=False), encoding='utf-8')
    dec = tmp / 'decisoes'
    dec.mkdir()
    (dec / 'd_all.py').write_text('D = ' + repr([tuple(e) for e in decision_lines(overrides)]) + '\n', encoding='utf-8')
    return tmp / 'spec.md', tmp / 'export.json', dec, tmp / 'out'


class CatalogTest(unittest.TestCase):
    def test_catalogo_tem_4_areas_15_itens_com_apostila_e_linha_da_lista(self):
        cat = mod.parse_catalogo(SPEC)
        self.assertEqual(len(cat), 15)
        self.assertEqual(len({c['area'] for c in cat}), 4)
        rg = next(c for c in cat if c['item'] == 'Revisão gêneros e tipos textuais')
        self.assertEqual((rg['apostila'], rg['linha']), (3, 7))
        iv = next(c for c in cat if c['item'] == 'Intertextualidade/Vozes do texto')
        self.assertEqual(iv['linha'], 7)  # "Intertextualidade/ Vozes do texto" na lista original

    def test_item_do_catalogo_fora_da_lista_original_e_recusado(self):
        with self.assertRaises(mod.ValidationError):
            mod.parse_catalogo(SPEC.replace('Hifenização; Relações', 'Pontuação; Relações'))


class GenerateTest(unittest.TestCase):
    def test_gera_saidas_reconciliadas_plano_e_amostra_cega(self):
        with tempfile.TemporaryDirectory() as d:
            spec, export, dec, out = write_case(Path(d))
            summary = mod.generate_all(spec, export, dec, out)
            self.assertEqual(summary['reconciliacao']['formula'], '120 = 120 + 0')
            self.assertEqual(summary['por_item']['Revisão gêneros e tipos textuais'], 0)
            self.assertEqual(summary['aproximacoes'], 24)
            counts = json.loads((out / 'contagens.json').read_text(encoding='utf-8'))
            self.assertEqual(sum(counts['por_area'].values()), 120)
            self.assertEqual(sum(e['total'] for e in counts['por_edicao'].values()), 120)
            self.assertEqual(counts['numeracao']['suspeitas'], [])
            plan = json.loads((out / 'plano-aplicacao.json').read_text(encoding='utf-8'))
            payload = json.dumps(plan['changes'], ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
            self.assertEqual(plan['sha256'], hashlib.sha256(payload).hexdigest())
            self.assertTrue(all(c['proposed']['subsubtopic'] is None for c in plan['changes']))
            self.assertTrue(all(set(c['expected']) == {'subject', 'topic', 'subtopic', 'subsubtopic', 'contentHash'} for c in plan['changes']))
            sample = (out / 'amostra-cega' / 'amostra-cega-qa1.json').read_text(encoding='utf-8')
            self.assertNotIn('Tema antigo', sample)
            self.assertNotIn('Efeitos de sentido', sample)
            self.assertEqual(len(json.loads(sample)), 120)
            sha = (out / 'amostra-cega' / 'amostra-cega-qa1.sha256').read_text().split()[0]
            self.assertEqual(sha, hashlib.sha256(sample.encode('utf-8')).hexdigest())

    def _fails(self, overrides, pattern):
        with tempfile.TemporaryDirectory() as d:
            spec, export, dec, out = write_case(Path(d), overrides)
            with self.assertRaisesRegex(mod.ValidationError, pattern):
                mod.generate_all(spec, export, dec, out)
            self.assertFalse(out.exists())

    def test_evidencia_que_nao_e_trecho_literal_e_recusada(self):
        self._fails({'2012-Q03': lambda e: [e[0], e[1], e[2], 'trecho inventado que não existe', e[4]]}, 'literal')

    def test_aproximacao_sem_motivo_individual_e_recusada(self):
        self._fails({'2012-Q03': lambda e: [e[0], e[1], True, e[3], f'Justificativa concreta da {e[0]} sem explicar o desvio.']}, 'aproximação')

    def test_justificativa_repetida_e_recusada(self):
        rep = 'Mesma justificativa copiada para duas questões diferentes do lote.'
        self._fails({
            '2012-Q03': lambda e: [e[0], e[1], False, e[3], rep],
            '2012-Q04': lambda e: [e[0], e[1], False, e[3], rep],
        }, 'repetidas')

    def test_genero_no_item_duplicado_e_recusado(self):
        self._fails({'2013-Q01': lambda e: [e[0], 'RG', False, e[3], e[4]]}, 'Tipologia')

    def test_questao_sem_decisao_e_recusada(self):
        self._fails({'2020-Q07': lambda e: None}, 'faltando')

    def test_codigo_fora_da_lista_e_recusado(self):
        self._fails({'2010-Q01': lambda e: [e[0], 'PONT', False, e[3], e[4]]}, 'desconhecido')

    def test_evidencia_pode_vir_da_alternativa(self):
        with tempfile.TemporaryDirectory() as d:
            spec, export, dec, out = write_case(Path(d), {'2011-Q02': lambda e: [e[0], e[1], e[2], 'alternativa literal 2011-2', e[4]]})
            mod.generate_all(spec, export, dec, out)
            counts = json.loads((out / 'contagens.json').read_text(encoding='utf-8'))
            self.assertEqual(counts['evidencia_em_alternativa'], ['2011-Q02'])


if __name__ == '__main__':
    unittest.main()
