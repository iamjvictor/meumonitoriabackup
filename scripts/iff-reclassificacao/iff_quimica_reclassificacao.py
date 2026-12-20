"""Reclassificação das questões de Química do IFF pelo programa enviado em 20/12/2026.

Lê o programa de Química (2 níveis: área e item), valida as decisões manuais
feitas sobre as 126 questões de Ciências Naturais do IFF (preservando intocadas
as 29 de Física já aplicadas) e gera:
  - catalogo-quimica-iff.csv
  - revisao.csv / revisao.json
  - contagens.json
  - plano-aplicacao.json (com sha256 compatível com o script TS)
  - amostra-cega/amostra-cega-qa1.{csv,json,sha256}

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
FONTE_PROGRAMA = 'programa enviado pelo usuário 20/12/2026'
DECISAO_PROGRAMA = (
    'decisão do usuário 19–20/12/2026: programa único do IFF aplicado a todas as '
    'edições do Processo Seletivo – Cursos Técnicos; Ciências Naturais > Química > área > item'
)
MATERIA = 'Química'
BANCO_SUBJECT = 'Ciências Naturais'
BANCO_TOPIC = 'Química'

STATUS_ACEITA = 'aceita'
STATUS_REVISAO = 'revisão humana'
STATUS_FORA = 'fora do escopo'
STATUS_FISICA = 'protegida — Física aplicada'

VALID_DISCIPLINAS = {'QUIMICA', 'AMBIGUA_QUIMICA', 'BIOLOGIA', 'FISICA', 'AMBIENTE', 'FISICA_PROTEGIDA'}
FORBIDDEN_GENERIC_REASONS = {
    'não identificado como conteúdo de química',
    'conteúdo de química fora do programa ou dúvida de classificação',
    'dúvida de classificação',
    'fora do escopo',
    'revisão humana',
}


class ValidationError(Exception):
    pass


def normalize(text: str) -> str:
    text = unicodedata.normalize('NFC', text or '')
    return re.sub(r'\s+', ' ', text).strip()


def parse_programa_quimica(markdown: str) -> list[dict]:
    """Lê áreas numeradas (`1. Área` ou `## 1. Área`) e itens (`- Item`)."""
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
        raise ValidationError('programa de Química sem itens')
    return rows


def catalog_rows(catalog: list[dict]) -> list[dict]:
    out = []
    for entry in catalog:
        out.append({
            'escola': ESCOLA,
            'edicao': '2010–2023 (todas as edições — decisão do usuário)',
            'modalidade': MODALIDADE,
            'especialidade': ESPECIALIDADE,
            'materia': MATERIA,
            'area': entry['area'],
            'item': entry['item'],
            'banco_subject': BANCO_SUBJECT,
            'banco_topic': BANCO_TOPIC,
            'banco_subtopic': entry['area'],
            'banco_subsubtopic': entry['item'],
            'observacao': 'programa tem 2 níveis abaixo de Química e cabe inteiro nos 4 níveis do banco',
            'fonte': f"{FONTE_PROGRAMA} (linha {entry['linha']})",
            'confianca': 'alta',
        })
    return out


def catalog_index(catalog: list[dict]) -> dict[tuple[str, str], int]:
    return {(entry['area'], entry['item']): entry['linha'] for entry in catalog}


def validate_and_decide(h: dict, item: dict, index: dict[tuple[str, str], int]) -> dict:
    qid = item['id']
    is_applied_physics = item.get('topic') == 'Física'
    disc = h.get('disciplina', '')
    if disc not in VALID_DISCIPLINAS:
        raise ValidationError(f'{qid}: disciplina inválida {disc!r}')

    if is_applied_physics:
        if disc != 'FISICA_PROTEGIDA':
            raise ValidationError(f'{qid}: questão de Física já aplicada deve ter disciplina FISICA_PROTEGIDA')
        if h.get('area') or h.get('item'):
            raise ValidationError(f'{qid}: questão protegida de Física não pode receber sugestão de Química')
        return {
            'status': STATUS_FISICA,
            'motivo': h.get('motivo') or 'protegida — Física já aplicada no PR #47 (conferida: não cobra Química)',
            'linha_programa': None,
        }

    if disc == 'FISICA_PROTEGIDA':
        raise ValidationError(f'{qid}: questão não está aplicada como Física no banco')

    motivo = normalize(h.get('motivo', ''))
    if disc in {'BIOLOGIA', 'FISICA', 'AMBIENTE'}:
        if h.get('area') or h.get('item'):
            raise ValidationError(f'{qid}: questão fora do escopo não pode ter área/item de Química')
        if not motivo or motivo.lower() in FORBIDDEN_GENERIC_REASONS or len(motivo) < 15:
            raise ValidationError(f'{qid}: fora do escopo exige motivo específico da disciplina e conteúdo')
        expected_prefix = {'BIOLOGIA': 'biologia', 'FISICA': 'física', 'AMBIENTE': 'ambiente'}[disc]
        if not motivo.lower().startswith(expected_prefix):
            raise ValidationError(f'{qid}: motivo fora do escopo ({motivo!r}) deve iniciar com a disciplina ({expected_prefix})')
        return {'status': STATUS_FORA, 'motivo': motivo, 'linha_programa': None}

    # QUIMICA ou AMBIGUA_QUIMICA
    decisao = h.get('decisao', '')
    if decisao not in {STATUS_ACEITA, STATUS_REVISAO}:
        raise ValidationError(f'{qid}: decisão inválida {decisao!r}')

    area = normalize(h.get('area', ''))
    subitem = normalize(h.get('item', ''))
    linha = None
    if area or subitem:
        if (area, subitem) not in index:
            raise ValidationError(f'{qid}: área/item fora do catálogo: {(area, subitem)!r}')
        linha = index[(area, subitem)]

    if decisao == STATUS_ACEITA:
        if disc != 'QUIMICA':
            raise ValidationError(f'{qid}: disciplina ambígua não pode ser aceita')
        if not area or not subitem:
            raise ValidationError(f'{qid}: questão aceita exige área e item do catálogo')
        if h.get('confianca') != 'alta':
            raise ValidationError(f'{qid}: questão aceita exige confiança alta')
        evidencia = normalize(h.get('evidencia', ''))
        if not evidencia or len(evidencia) < 12 or evidencia not in normalize(item['statement_text']):
            raise ValidationError(f'{qid}: evidência {evidencia!r} não é trecho literal do enunciado')
        rotulo = normalize(h.get('rotulo_colado', ''))
        if rotulo and normalize(evidencia).lower() == rotulo.lower():
            raise ValidationError(f'{qid}: rótulo colado não pode ser usado como evidência')
        if item.get('image_urls') and h.get('imagem_verificada') != 'sim':
            raise ValidationError(f'{qid}: questão com imagem só pode ser aceita se texto autossuficiente e imagem verificada')
        return {'status': STATUS_ACEITA, 'motivo': motivo, 'linha_programa': linha}

    # revisão humana
    if not motivo or motivo.lower() in FORBIDDEN_GENERIC_REASONS or len(motivo) < 20:
        raise ValidationError(f'{qid}: revisão humana exige motivo concreto')
    evidencia = normalize(h.get('evidencia', ''))
    if evidencia and evidencia not in normalize(item['statement_text']):
        raise ValidationError(f'{qid}: evidência em revisão não é trecho do enunciado')
    return {'status': STATUS_REVISAO, 'motivo': motivo, 'linha_programa': linha}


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

    rows = []
    for item in items:
        h = hypotheses[item['id']]
        res = validate_and_decide(h, item, index)
        area = normalize(h.get('area', ''))
        subitem = normalize(h.get('item', ''))
        has_proposal = bool(area and subitem)
        taxonomy = [BANCO_SUBJECT, BANCO_TOPIC, area, subitem] if has_proposal else []
        sugestao = ' > '.join(taxonomy) if has_proposal else ''
        linha = res['linha_programa']
        if res['status'] == STATUS_FISICA:
            fonte = 'aplicação anterior aprovada (PR #47 — Física do IFF)'
        elif linha is not None:
            fonte = f'{FONTE_PROGRAMA} (linha {linha}); {DECISAO_PROGRAMA}'
        else:
            fonte = f'{FONTE_PROGRAMA}; {DECISAO_PROGRAMA}'

        cur_parts = [item['subject'], item.get('topic'), item.get('subtopic'), item.get('subsubtopic')]
        rows.append({
            'id': item['id'],
            'edicao': item['exam_name'],
            'ano': item['exam_year'],
            'numero': (item.get('raw_payload') or {}).get('numero'),
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'imagem_verificada': h.get('imagem_verificada', '') or ('sim' if not item.get('image_urls') else 'não'),
            'rotulo_colado': normalize(h.get('rotulo_colado', '')),
            'enunciado_resumido': normalize(item['statement_text'])[:240],
            'classificacao_atual': ' > '.join(p for p in cur_parts if p),
            'competencias_atuais': ' ; '.join(item.get('competencias') or []),
            'disciplina_identificada': h['disciplina'],
            'nova_sugestao': sugestao,
            'banco_subject': BANCO_SUBJECT if has_proposal else '',
            'banco_topic': BANCO_TOPIC if has_proposal else '',
            'banco_subtopic': area if has_proposal else '',
            'banco_subsubtopic': subitem if has_proposal else '',
            'confianca': h.get('confianca', '') if has_proposal else '',
            'evidencia': normalize(h.get('evidencia', '')),
            'status': res['status'],
            'motivo': res['motivo'],
            'parece_quimica_em_fisica': h.get('parece_quimica', 'não') if res['status'] == STATUS_FISICA else '',
            'fonte_programa': fonte,
        })
    return {'rows': rows, 'counts': compute_counts(rows, export['total'], index)}


def compute_counts(rows: list[dict], total_banco: int, index: dict[tuple[str, str], int]) -> dict:
    by_status = Counter(r['status'] for r in rows)
    by_disc = Counter(r['disciplina_identificada'] for r in rows)
    aceitas = [r for r in rows if r['status'] == STATUS_ACEITA]
    revisao = [r for r in rows if r['status'] == STATUS_REVISAO]
    fora = [r for r in rows if r['status'] == STATUS_FORA]
    fisica = [r for r in rows if r['status'] == STATUS_FISICA]

    fora_catalogo = [
        r['id'] for r in rows
        if (r['banco_subtopic'] or r['banco_subsubtopic'])
        and (r['banco_subtopic'], r['banco_subsubtopic']) not in index
    ]
    if fora_catalogo:
        raise ValidationError(f'itens fora do catálogo: {fora_catalogo}')

    por_edicao_detalhado = {}
    for ano in sorted({r['ano'] for r in rows}):
        ed_rows = [r for r in rows if r['ano'] == ano]
        c = Counter(r['status'] for r in ed_rows)
        por_edicao_detalhado[str(ano)] = {
            'total': len(ed_rows),
            'aceitas': c.get(STATUS_ACEITA, 0),
            'revisao_humana': c.get(STATUS_REVISAO, 0),
            'fora_escopo': c.get(STATUS_FORA, 0),
            'fisica_protegida': c.get(STATUS_FISICA, 0),
            'rejected_no_banco': sum(1 for r in ed_rows if r['status_no_banco'] == 'REJECTED'),
        }

    reconcilia = (
        len(rows) == total_banco
        and (len(aceitas) + len(revisao) + len(fora) + len(fisica)) == total_banco
        and len(fisica) == 29
        and len(fora_catalogo) == 0
    )
    if not reconcilia:
        raise ValidationError('contagens não reconciliam com o banco (126 = aceitas + revisão + fora + 29 Física)')

    return {
        'total_banco': total_banco,
        'total_com_status': len(rows),
        'fora_do_catalogo': len(fora_catalogo),
        'reconcilia': reconcilia,
        'reconciliacao': {
            'aceitas': len(aceitas),
            'revisao_humana': len(revisao),
            'fora_escopo': len(fora),
            'fisica_protegida': len(fisica),
            'total': len(rows),
        },
        'fisica_protegida_que_parece_quimica': [
            r['id'] for r in fisica if r.get('parece_quimica_em_fisica') == 'sim'
        ],
        'por_status': dict(by_status),
        'por_disciplina': dict(by_disc),
        'fora_escopo_por_disciplina': dict(Counter(r['disciplina_identificada'] for r in fora)),
        'aceitas_por_area': dict(Counter(r['banco_subtopic'] for r in aceitas)),
        'aceitas_por_item': dict(Counter(f"{r['banco_subtopic']} > {r['banco_subsubtopic']}" for r in aceitas)),
        'sugestoes_totais_por_item': dict(Counter(
            f"{r['banco_subtopic']} > {r['banco_subsubtopic']}"
            for r in rows if r['banco_subtopic'] and r['banco_subsubtopic']
        )),
        'questoes_com_rotulo_colado': sum(1 for r in rows if r['rotulo_colado']),
        'por_edicao': por_edicao_detalhado,
    }


def application_plan(review_rows: list[dict], export: dict) -> dict:
    by_id = {i['id']: i for i in export['items']}
    changes = []
    for row in review_rows:
        if row['status'] != STATUS_ACEITA:
            continue
        item = by_id[row['id']]
        if item.get('topic') == 'Física':
            raise ValidationError(f"tentativa de incluir questão protegida de Física no plano: {row['id']}")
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
                'subsubtopic': row['banco_subsubtopic'],
                'taxonomyPath': [
                    row['banco_subject'],
                    row['banco_topic'],
                    row['banco_subtopic'],
                    row['banco_subsubtopic'],
                ],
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
    csv_rows = []
    json_rows = []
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
                f"({a.get('label', '')}) {normalize(a.get('text') or a.get('texto') or '')}"
                if isinstance(a, dict) else normalize(str(a))
                for a in alts
            ),
            'gabarito': item.get('correct_answer') or '',
            'image_urls': ' ; '.join(item.get('image_urls') or []),
            'ref_disciplina': '',
            'ref_area': '',
            'ref_item': '',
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
    catalog = parse_programa_quimica(programa_path.read_text(encoding='utf-8'))
    export = json.loads(export_path.read_text(encoding='utf-8'))
    hypotheses = load_hypotheses(hypotheses_path)

    out_dir.mkdir(parents=True, exist_ok=True)
    review = build_review(catalog, export, hypotheses)

    write_csv(out_dir / 'catalogo-quimica-iff.csv', catalog_rows(catalog))
    write_csv(out_dir / 'revisao.csv', review['rows'])
    (out_dir / 'revisao.json').write_text(
        json.dumps(review['rows'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )
    (out_dir / 'contagens.json').write_text(
        json.dumps(review['counts'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )
    plan = application_plan(review['rows'], export)
    (out_dir / 'plano-aplicacao.json').write_text(
        json.dumps(plan, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )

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
        f'{sha_json}  amostra-cega-qa1.json\n{sha_csv}  amostra-cega-qa1.csv\n',
        encoding='utf-8',
    )
    return {
        'counts': review['counts'],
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
    print('Uso: python3 iff_quimica_reclassificacao.py <programa.md> <export.json> <hipoteses.csv> <pasta-saida>')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
