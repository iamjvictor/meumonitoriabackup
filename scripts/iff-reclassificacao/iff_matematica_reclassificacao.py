"""Reclassificação das questões de Matemática do IFF pelo programa enviado em 22/12/2026.

Lê o programa de Matemática (2 níveis abaixo de Matemática: área e item, 5 áreas e 17 itens), valida as
decisões da leitura integral das questões de Matemática do IFF e gera:
  - catalogo.csv
  - revisao.csv / revisao.json
  - contagens.json (reconciliação total = aceitas + revisão humana + fora do escopo; aproximações à parte)
  - plano-aplicacao.json (sha256 compatível com o script TS reclassify-iff-math.ts)
  - amostra-cega/amostra-cega-qa1.{csv,json,sha256}

Regras do usuário (22/12/2026): toda questão de Matemática recebe área e item da lista (inclusive as em
revisão humana, como sugestão); conteúdo que não aparece literalmente na lista vai para o item mais próximo
com aproximacao=sim e justificativa individual; revisão humana só por impedimento real de leitura.

Não acessa nem altera o banco de dados.
"""
from __future__ import annotations

import csv
import hashlib
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path

ESCOLA = 'Instituto Federal Fluminense'
MODALIDADE = 'Cursos Técnicos Integrados (programa único IFF)'
ESPECIALIDADE = 'Geral'
FONTE_PROGRAMA = 'programa enviado pelo usuário 22/12/2026'
DECISAO_PROGRAMA = (
    'decisão do usuário 19/12/2026 (IFF tratado como um só) e 22/12/2026 (todas as questões de Matemática '
    'só nos 17 itens da lista): Matemática > área > item'
)
MATERIA = 'Matemática'
EXPECTED_AREAS = 5
EXPECTED_ITEMS = 17

STATUS_ACEITA = 'aceita'
STATUS_REVISAO = 'revisão humana'
STATUS_FORA = 'fora do escopo'

VALID_MATERIAS = {'MATEMATICA', 'OUTRA_MATERIA'}
FORBIDDEN_GENERIC_REASONS = {
    'dúvida de classificação',
    'fora do escopo',
    'revisão humana',
    'conteúdo fora do programa',
    'não identificado',
    'imagem',
    'texto truncado',
}


class ValidationError(Exception):
    pass


def normalize(text: str) -> str:
    text = unicodedata.normalize('NFC', text or '')
    return re.sub(r'\s+', ' ', text).strip()


def parse_programa(markdown: str) -> list[dict]:
    """Lê áreas numeradas (`1. Área`) e itens (`- Item`) com o número da linha do arquivo."""
    rows: list[dict] = []
    area = None
    for line_no, raw in enumerate(markdown.splitlines(), start=1):
        heading = re.match(r'^(?:##\s+)?\d+\.\s+(.+?)\s*$', raw.strip())
        if heading and not raw.lstrip().startswith('-'):
            area = heading.group(1)
            continue
        if area is None:
            continue
        item_match = re.match(r'^\s*-\s+(.+?)\s*$', raw)
        if item_match:
            rows.append({'area': area, 'item': item_match.group(1), 'linha': line_no})
        elif raw.strip() and not raw.startswith((' ', '\t', '-')):
            area = None
    if not rows:
        raise ValidationError('programa de Matemática sem itens')
    areas = {r['area'] for r in rows}
    if len(areas) != EXPECTED_AREAS or len(rows) != EXPECTED_ITEMS:
        raise ValidationError(
            f'programa deve ter {EXPECTED_AREAS} áreas e {EXPECTED_ITEMS} itens; lido {len(areas)} e {len(rows)}'
        )
    keys = [(r['area'], r['item']) for r in rows]
    if len(set(keys)) != len(keys):
        raise ValidationError('programa com item repetido')
    return rows


def catalog_rows(catalog: list[dict]) -> list[dict]:
    return [
        {
            'escola': ESCOLA,
            'edicao': '2010–2023 (todas as edições — decisão do usuário)',
            'modalidade': MODALIDADE,
            'especialidade': ESPECIALIDADE,
            'materia': MATERIA,
            'area': entry['area'],
            'item': entry['item'],
            'banco_subject': MATERIA,
            'banco_topic': entry['area'],
            'banco_subtopic': entry['item'],
            'banco_subsubtopic': '',
            'observacao': 'programa tem 2 níveis abaixo de Matemática: área = topic, item = subtopic; subsubtopic vazio',
            'fonte': f"{FONTE_PROGRAMA} (linha {entry['linha']})",
            'confianca': 'alta',
        }
        for entry in catalog
    ]


def catalog_index(catalog: list[dict]) -> dict[tuple[str, str], int]:
    return {(entry['area'], entry['item']): entry['linha'] for entry in catalog}


def alternatives_text(item: dict) -> list[str]:
    out = []
    for alt in item.get('alternatives') or []:
        if isinstance(alt, dict):
            out.append(normalize(alt.get('text') or ''))
    return out


def evidence_source(evidencia: str, item: dict) -> str | None:
    ev = normalize(evidencia)
    if ev and ev in normalize(item['statement_text']):
        return 'enunciado'
    if ev and any(ev in alt for alt in alternatives_text(item)):
        return 'alternativa'
    return None


def is_generic(motivo: str, minimum: int) -> bool:
    m = normalize(motivo).lower()
    return not m or m in FORBIDDEN_GENERIC_REASONS or len(m) < minimum


def validate_and_decide(h: dict, item: dict, index: dict[tuple[str, str], int]) -> dict:
    qid = item['id']
    materia = h.get('materia_identificada', '')
    if materia not in VALID_MATERIAS:
        raise ValidationError(f'{qid}: matéria identificada inválida {materia!r}')
    motivo = normalize(h.get('motivo', ''))
    decisao = h.get('decisao', '')

    if materia == 'OUTRA_MATERIA':
        if decisao != STATUS_FORA:
            raise ValidationError(f'{qid}: questão de outra matéria deve ser fora do escopo')
        if h.get('area') or h.get('item'):
            raise ValidationError(f'{qid}: questão fora do escopo não pode ter área/item de Matemática')
        if is_generic(motivo, 15):
            raise ValidationError(f'{qid}: fora do escopo exige motivo específico (matéria e conteúdo)')
        return {'status': STATUS_FORA, 'motivo': motivo, 'linha_programa': None, 'evidencia_origem': ''}

    if decisao not in {STATUS_ACEITA, STATUS_REVISAO}:
        raise ValidationError(f'{qid}: decisão inválida {decisao!r} para questão de Matemática')

    area = normalize(h.get('area', ''))
    subitem = normalize(h.get('item', ''))
    if not area or not subitem:
        raise ValidationError(f'{qid}: toda questão de Matemática exige área e item da lista (inclusive revisão)')
    if (area, subitem) not in index:
        raise ValidationError(f'{qid}: área/item fora do catálogo: {(area, subitem)!r}')
    linha = index[(area, subitem)]

    aprox = h.get('aproximacao', 'não')
    if aprox not in {'sim', 'não'}:
        raise ValidationError(f'{qid}: aproximacao deve ser sim ou não')
    obs = normalize(h.get('observacao', ''))
    if aprox == 'sim' and (not obs.startswith('Aproximação:') or len(obs) < 40):
        raise ValidationError(f'{qid}: aproximação exige justificativa individual iniciada por "Aproximação:"')

    evidencia = normalize(h.get('evidencia', ''))
    origem = evidence_source(evidencia, item) if evidencia else None
    rotulo = normalize(h.get('rotulo_colado', ''))

    if decisao == STATUS_ACEITA:
        if h.get('confianca') != 'alta':
            raise ValidationError(f'{qid}: questão aceita exige confiança alta')
        if is_generic(motivo, 25):
            raise ValidationError(f'{qid}: questão aceita exige justificativa concreta da resolução')
        if len(evidencia) < 12 or origem is None:
            raise ValidationError(f'{qid}: evidência {evidencia!r} não é trecho literal do enunciado/alternativas')
        if rotulo and any(normalize(r).lower() == evidencia.lower() for r in rotulo.split(';')):
            raise ValidationError(f'{qid}: rótulo colado não pode ser usado como evidência')
        if item.get('image_urls') and not str(h.get('imagem_verificada', '')).startswith('sim'):
            raise ValidationError(f'{qid}: questão com imagem só pode ser aceita com imagem verificada')
        return {'status': STATUS_ACEITA, 'motivo': motivo, 'linha_programa': linha, 'evidencia_origem': origem}

    # revisão humana: só impedimento real de leitura, motivo concreto e sugestão de item
    if is_generic(motivo, 40):
        raise ValidationError(f'{qid}: revisão humana exige motivo concreto do impedimento de leitura')
    if 'Sugestão:' not in motivo:
        raise ValidationError(f'{qid}: revisão humana exige registrar a sugestão de item no motivo')
    if evidencia and origem is None:
        raise ValidationError(f'{qid}: evidência em revisão não é trecho do enunciado/alternativas')
    return {'status': STATUS_REVISAO, 'motivo': motivo, 'linha_programa': linha, 'evidencia_origem': origem or ''}


def load_hypotheses(path: Path) -> dict[str, dict]:
    with path.open(encoding='utf-8') as fh:
        rows = list(csv.DictReader(fh))
    by_id: dict[str, dict] = {}
    for row in rows:
        qid = row['question_id']
        if qid in by_id:
            raise ValidationError(f'hipótese duplicada para {qid}')
        by_id[qid] = row
    return by_id


def build_review(catalog: list[dict], export: dict, hypotheses: dict[str, dict]) -> dict:
    index = catalog_index(catalog)
    items = export['items']
    if len(items) != export['total']:
        raise ValidationError(f"exportação incompleta: {len(items)} de {export['total']}")
    ids = {i['id'] for i in items}
    if ids != set(hypotheses.keys()):
        missing = ids - set(hypotheses.keys())
        extra = set(hypotheses.keys()) - ids
        raise ValidationError(f'hipóteses divergentes do export: faltando={len(missing)}, extras={len(extra)}')

    motivos_vistos: Counter[str] = Counter()
    rows = []
    for item in items:
        h = hypotheses[item['id']]
        res = validate_and_decide(h, item, index)
        motivos_vistos[res['motivo']] += 1
        area = normalize(h.get('area', ''))
        subitem = normalize(h.get('item', ''))
        has_proposal = bool(area and subitem)
        linha = res['linha_programa']
        fonte = (
            f'{FONTE_PROGRAMA} (linha {linha}); {DECISAO_PROGRAMA}' if linha is not None
            else f'{FONTE_PROGRAMA}; {DECISAO_PROGRAMA}'
        )
        cur_parts = [item['subject'], item.get('topic'), item.get('subtopic'), item.get('subsubtopic')]
        aprox = h.get('aproximacao', 'não') == 'sim' and has_proposal
        obs = normalize(h.get('observacao', ''))
        rows.append({
            'id': item['id'],
            'edicao': item['exam_name'],
            'ano': item['exam_year'],
            'numero': (item.get('raw_payload') or {}).get('numero'),
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'imagem_verificada': h.get('imagem_verificada', ''),
            'rotulo_colado': normalize(h.get('rotulo_colado', '')),
            'enunciado_resumido': normalize(item['statement_text'])[:240],
            'classificacao_atual': ' > '.join(p for p in cur_parts if p),
            'materia_identificada': h['materia_identificada'],
            'nova_sugestao': ' > '.join([MATERIA, area, subitem]) if has_proposal else '',
            'banco_subject': MATERIA if has_proposal else '',
            'banco_topic': area if has_proposal else '',
            'banco_subtopic': subitem if has_proposal else '',
            'confianca': h.get('confianca', '') if has_proposal else '',
            'aproximacao': 'sim' if aprox else 'não',
            'justificativa_aproximacao': obs if aprox else '',
            'evidencia': normalize(h.get('evidencia', '')),
            'evidencia_origem': res['evidencia_origem'],
            'status': res['status'],
            'motivo': res['motivo'],
            'observacao': '' if aprox else obs,
            'fonte_programa': fonte,
        })

    repetidos = [m for m, n in motivos_vistos.items() if n > 1]
    if repetidos:
        raise ValidationError(f'motivos repetidos (devem ser individuais): {repetidos[:3]}')
    return {'rows': rows, 'counts': compute_counts(rows, export, catalog)}


def compute_counts(rows: list[dict], export: dict, catalog: list[dict]) -> dict:
    index = catalog_index(catalog)
    total_banco = export['total']
    aceitas = [r for r in rows if r['status'] == STATUS_ACEITA]
    revisao = [r for r in rows if r['status'] == STATUS_REVISAO]
    fora = [r for r in rows if r['status'] == STATUS_FORA]
    aprox = [r for r in rows if r['aproximacao'] == 'sim']

    fora_catalogo = [
        r['id'] for r in rows
        if (r['banco_topic'] or r['banco_subtopic']) and (r['banco_topic'], r['banco_subtopic']) not in index
    ]
    if fora_catalogo:
        raise ValidationError(f'itens fora do catálogo: {fora_catalogo}')
    sem_item = [r['id'] for r in rows if r['materia_identificada'] == 'MATEMATICA' and not r['banco_subtopic']]
    if sem_item:
        raise ValidationError(f'questões de Matemática sem item da lista: {sem_item}')

    por_edicao = {}
    for ano in sorted({r['ano'] for r in rows}):
        ed = [r for r in rows if r['ano'] == ano]
        c = Counter(r['status'] for r in ed)
        por_edicao[str(ano)] = {
            'total': len(ed),
            'aceitas': c.get(STATUS_ACEITA, 0),
            'aceitas_aproximacao': sum(1 for r in ed if r['status'] == STATUS_ACEITA and r['aproximacao'] == 'sim'),
            'revisao_humana': c.get(STATUS_REVISAO, 0),
            'fora_escopo': c.get(STATUS_FORA, 0),
            'rejected_no_banco': sum(1 for r in ed if r['status_no_banco'] == 'REJECTED'),
        }

    reconcilia = len(rows) == total_banco and len(aceitas) + len(revisao) + len(fora) == total_banco
    if not reconcilia:
        raise ValidationError('contagens não reconciliam: total do banco ≠ aceitas + revisão humana + fora do escopo')

    def by_item(rs):
        return dict(sorted(Counter(f"{r['banco_topic']} > {r['banco_subtopic']}" for r in rs).items()))

    return {
        'total_banco': total_banco,
        'total_com_status': len(rows),
        'fora_do_catalogo': 0,
        'reconcilia': reconcilia,
        'reconciliacao': {
            'aceitas': len(aceitas),
            'revisao_humana': len(revisao),
            'fora_escopo': len(fora),
            'total': len(rows),
            'formula': f'{total_banco} = {len(aceitas)} + {len(revisao)} + {len(fora)}',
        },
        'aproximacoes': {
            'total': len(aprox),
            'entre_aceitas': sum(1 for r in aprox if r['status'] == STATUS_ACEITA),
            'entre_revisao_humana': sum(1 for r in aprox if r['status'] == STATUS_REVISAO),
            'por_item': by_item(aprox),
            'questoes': [f"{r['ano']}-Q{r['numero']}" for r in aprox],
        },
        'aceitas_por_area': dict(sorted(Counter(r['banco_topic'] for r in aceitas).items())),
        'aceitas_por_item': by_item(aceitas),
        'itens_sem_questao_aceita': [
            f"{e['area']} > {e['item']}" for e in catalog
            if not any(r['banco_topic'] == e['area'] and r['banco_subtopic'] == e['item'] for r in aceitas)
        ],
        'revisao_por_item_sugerido': by_item(revisao),
        'sugestoes_totais_por_item': by_item([r for r in rows if r['banco_subtopic']]),
        'por_status_no_banco': dict(Counter(r['status_no_banco'] for r in rows)),
        'questoes_com_imagem': sum(1 for r in rows if r['tem_imagem'] == 'sim'),
        'questoes_com_rotulo_colado': sum(1 for r in rows if r['rotulo_colado']),
        'evidencia_em_alternativa': [f"{r['ano']}-Q{r['numero']}" for r in rows if r['evidencia_origem'] == 'alternativa'],
        'por_edicao': por_edicao,
        'inventario_iff_por_materia_status': export.get('iffBySubjectStatus', []),
        'cadastradas_por_engano_em_outra_materia': misfiled_check(export),
    }


def misfiled_check(export: dict) -> dict:
    """Confere, por edição, se a numeração das questões de Matemática é contínua e se nenhuma questão de outra
    matéria ocupa a faixa numérica de Matemática na prova (indício de cadastro na matéria errada)."""
    others = export.get('otherSubjects')
    if others is None:
        return {'verificado': False}
    by_year: dict[int, dict] = {}
    for item in export['items']:
        num = (item.get('raw_payload') or {}).get('numero')
        by_year.setdefault(item['exam_year'], {'mat': [], 'outras': []})['mat'].append(num)
    for o in others:
        by_year.setdefault(o['exam_year'], {'mat': [], 'outras': []})['outras'].append((o['numero'], o['subject']))
    edicoes = {}
    suspeitas = []
    for ano, d in sorted(by_year.items()):
        mat = sorted(n for n in d['mat'] if n is not None)
        faixa = (mat[0], mat[-1]) if mat else None
        continua = bool(mat) and mat == list(range(mat[0], mat[-1] + 1))
        invasoras = [(n, s) for n, s in d['outras'] if faixa and n is not None and faixa[0] <= n <= faixa[1]]
        suspeitas += [f'{ano}-Q{n} ({s})' for n, s in invasoras]
        edicoes[str(ano)] = {
            'faixa_matematica': f'{faixa[0]}–{faixa[1]}' if faixa else None,
            'questoes_matematica': len(mat),
            'numeracao_continua': continua,
            'outras_materias_na_faixa': len(invasoras),
            'total_prova': len(mat) + len(d['outras']),
        }
    return {
        'verificado': True,
        'outras_questoes_iff': len(others),
        'suspeitas': suspeitas,
        'edicoes': edicoes,
    }


def application_plan(review_rows: list[dict], export: dict) -> dict:
    by_id = {i['id']: i for i in export['items']}
    changes = []
    for row in review_rows:
        if row['status'] != STATUS_ACEITA:
            continue
        item = by_id[row['id']]
        changes.append({
            'id': row['id'],
            'expected': {
                'subject': item['subject'],
                'topic': item.get('topic'),
                'subtopic': item.get('subtopic'),
                'subsubtopic': item.get('subsubtopic'),
                'contentHash': item.get('content_hash'),
            },
            'proposed': {
                'subject': row['banco_subject'],
                'topic': row['banco_topic'],
                'subtopic': row['banco_subtopic'],
                'subsubtopic': None,
                'taxonomyPath': [row['banco_subject'], row['banco_topic'], row['banco_subtopic']],
            },
        })
    payload = json.dumps(changes, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return {
        'source': f'{FONTE_PROGRAMA}; {DECISAO_PROGRAMA}',
        'sha256': hashlib.sha256(payload).hexdigest(),
        'changes': changes,
    }


def blind_sample(export: dict, review_rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Censo das questões aceitas e em revisão humana, sem sugestão nem classificação atual."""
    included = {r['id'] for r in review_rows if r['status'] in {STATUS_ACEITA, STATUS_REVISAO}}
    csv_rows, json_rows = [], []
    for item in export['items']:
        if item['id'] not in included:
            continue
        alts = item.get('alternatives') or []
        numero = (item.get('raw_payload') or {}).get('numero')
        csv_rows.append({
            'id': item['id'],
            'ano': item['exam_year'],
            'numero': numero,
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'enunciado': normalize(item['statement_text']),
            'alternativas': ' | '.join(
                f"({a.get('label', '')}) {normalize(a.get('text') or '')}" if isinstance(a, dict) else normalize(str(a))
                for a in alts
            ),
            'gabarito': item.get('correct_answer') or '',
            'image_urls': ' ; '.join(item.get('image_urls') or []),
            'ref_area': '',
            'ref_item': '',
            'ref_aproximacao': '',
            'ref_status': '',
            'ref_observacao': '',
        })
        json_rows.append({
            'id': item['id'],
            'edicao': item['exam_name'],
            'ano': item['exam_year'],
            'numero': numero,
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'image_urls': item.get('image_urls') or [],
            'statement_text': item['statement_text'],
            'alternatives': [
                {'label': a.get('label'), 'text': a.get('text'), 'isCorrect': a.get('isCorrect')}
                for a in alts if isinstance(a, dict)
            ],
            'correct_answer': item.get('correct_answer'),
        })
    return csv_rows, json_rows


def write_csv(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('w', encoding='utf-8', newline='') as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def generate_all(programa_path: Path, export_path: Path, hypotheses_path: Path, out_dir: Path) -> dict:
    catalog = parse_programa(programa_path.read_text(encoding='utf-8'))
    export = json.loads(export_path.read_text(encoding='utf-8'))
    hypotheses = load_hypotheses(hypotheses_path)

    out_dir.mkdir(parents=True, exist_ok=True)
    review = build_review(catalog, export, hypotheses)

    write_csv(out_dir / 'catalogo.csv', catalog_rows(catalog))
    write_csv(out_dir / 'revisao.csv', review['rows'])
    (out_dir / 'revisao.json').write_text(json.dumps(review['rows'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (out_dir / 'contagens.json').write_text(json.dumps(review['counts'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    plan = application_plan(review['rows'], export)
    (out_dir / 'plano-aplicacao.json').write_text(json.dumps(plan, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    sample_dir = out_dir / 'amostra-cega'
    sample_dir.mkdir(parents=True, exist_ok=True)
    csv_rows, json_rows = blind_sample(export, review['rows'])
    csv_path = sample_dir / 'amostra-cega-qa1.csv'
    json_path = sample_dir / 'amostra-cega-qa1.json'
    write_csv(csv_path, csv_rows)
    json_bytes = (json.dumps(json_rows, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    json_path.write_bytes(json_bytes)
    sha_json = hashlib.sha256(json_bytes).hexdigest()
    sha_csv = hashlib.sha256(csv_path.read_bytes()).hexdigest()
    (sample_dir / 'amostra-cega-qa1.sha256').write_text(
        f'{sha_json}  amostra-cega-qa1.json\n{sha_csv}  amostra-cega-qa1.csv\n', encoding='utf-8'
    )
    return {
        'counts': review['counts']['reconciliacao'],
        'aproximacoes': review['counts']['aproximacoes']['total'],
        'plan_changes': len(plan['changes']),
        'plan_sha256': plan['sha256'],
        'sample_size': len(json_rows),
        'sample_json_sha256': sha_json,
        'sample_csv_sha256': sha_csv,
    }


def main(argv: list[str]) -> int:
    if len(argv) == 4:
        summary = generate_all(Path(argv[0]), Path(argv[1]), Path(argv[2]), Path(argv[3]))
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0
    print('Uso: python3 iff_matematica_reclassificacao.py <programa.md> <export.json> <hipoteses.csv> <pasta-saida>')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
