"""Reclassificação das questões do IFF pelo programa enviado pelo usuário.

Monta o catálogo a partir do programa em Markdown, valida as hipóteses de
classificação contra ele e gera os arquivos de revisão (CSV/JSON), as contagens
que reconciliam com o banco e a amostra cega para o QA. Não acessa o banco.

Uso:
  python3 iff_reclassificacao.py catalogo <programa.md> <catalogo.csv>
  python3 iff_reclassificacao.py revisao <programa.md> <export.json> <hipoteses.csv> <pasta-saida>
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

FONTE_PROGRAMA = 'programa enviado pelo usuário 19/12/2026'
DECISAO_PROGRAMA = (
    'decisão do usuário 19/12/2026: programa único do IFF, aplicado a todas as edições '
    'do Processo Seletivo – Cursos Técnicos (substitui a regra "programa da própria edição")'
)
MATERIA = 'Física'
BANCO_SUBJECT = 'Ciências Naturais'
BANCO_TOPIC = 'Física'
STATUS_ACEITA = 'aceita'
STATUS_REVISAO = 'revisão humana'
STATUS_PENDENTE = 'pendente'
STATUS_FORA = 'fora do escopo (outra disciplina)'
DISCIPLINAS = {'FISICA', 'AMBIGUA', 'OUTRA'}
MOTIVO_PROGRAMA = (
    'programa enviado (Física da matriz SUBSEQUENTE) difere do programa da prova '
    '(Ciências Naturais da matriz INTEGRADO) — aceite depende de aprovação do uso do programa'
)


class ValidationError(Exception):
    pass


def normalize(text: str) -> str:
    text = unicodedata.normalize('NFC', text or '')
    return re.sub(r'\s+', ' ', text).strip()


def parse_programa(markdown: str) -> list[dict]:
    """Lê áreas (##), tópicos (- ) e subtópicos (  - ) do programa.

    Área sem subnível (ex.: Astronomia) vira linhas de tópico com subtópico vazio.
    """
    rows: list[dict] = []
    area = None
    topico = None
    for line_no, raw in enumerate(markdown.splitlines(), start=1):
        heading = re.match(r'^##\s+\d+\.\s+(.+?)\s*$', raw)
        if heading:
            area, topico = heading.group(1), None
            continue
        if area is None:
            continue
        sub = re.match(r'^\s{2,}-\s+(.+?)\s*$', raw)
        top = re.match(r'^-\s+(.+?)\s*$', raw)
        if top:
            topico = top.group(1)
            rows.append({'area': area, 'topico': topico, 'subtopico': '', 'linha': line_no})
        elif sub and topico:
            rows.append({'area': area, 'topico': topico, 'subtopico': sub.group(1), 'linha': line_no})
        elif raw.strip() and not raw.startswith((' ', '-')):
            # Texto livre (ex.: "Observação: ...") encerra a lista de itens.
            area, topico = None, None
    # Tópico com subtópicos: a linha só do tópico sai do catálogo (fica implícita).
    with_children = {(r['area'], r['topico']) for r in rows if r['subtopico']}
    catalog = [r for r in rows if r['subtopico'] or (r['area'], r['topico']) not in with_children]
    if not catalog:
        raise ValidationError('programa sem itens')
    return catalog


def catalog_rows(catalog: list[dict]) -> list[dict]:
    """Linha do catálogo com o mapeamento para a hierarquia do banco."""
    out = []
    for item in catalog:
        sem_subnivel = not item['subtopico']
        out.append({
            'materia': MATERIA,
            'area': item['area'],
            'topico': item['topico'],
            'subtopico': item['subtopico'],
            'banco_subject': BANCO_SUBJECT,
            'banco_topic': BANCO_TOPIC,
            'banco_subtopic': item['area'],
            'banco_subsubtopic': item['topico'],
            'item_fino_fora_do_banco': item['subtopico'],
            'observacao': 'item de nível 2 sem subnível no programa' if sem_subnivel
            else 'subtópico do programa não cabe nos 4 níveis; fica só no arquivo de revisão',
            'fonte': f"{FONTE_PROGRAMA} (linha {item['linha']})",
            'confianca': 'alta',
        })
    return out


def catalog_index(catalog: list[dict]) -> dict:
    index: dict = {}
    for item in catalog:
        index.setdefault((item['area'], item['topico']), set()).add(item['subtopico'])
    return index


def validate_hypothesis(h: dict, index: dict, statement: str) -> None:
    disciplina = h['disciplina']
    if disciplina not in DISCIPLINAS:
        raise ValidationError(f"{h['question_id']}: disciplina inválida {disciplina!r}")
    if disciplina != 'FISICA':
        if h.get('area') or h.get('topico'):
            raise ValidationError(f"{h['question_id']}: só questão de Física recebe área/tópico")
        return
    key = (h['area'], h['topico'])
    if key not in index:
        raise ValidationError(f"{h['question_id']}: tópico fora do catálogo {key}")
    sub = h.get('subtopico_sugerido') or ''
    if sub and sub not in index[key]:
        raise ValidationError(f"{h['question_id']}: subtópico {sub!r} não pertence a {key}")
    if h.get('confianca') not in {'alta', 'media'}:
        raise ValidationError(f"{h['question_id']}: confiança inválida")
    evidence = normalize(h.get('evidencia', ''))
    if not evidence or evidence not in normalize(statement):
        raise ValidationError(f"{h['question_id']}: evidência não é trecho do enunciado")


def decide(h: dict, item: dict, programa_da_edicao: bool) -> dict:
    """Aplica as regras de aceite da skill de classificação pelo edital."""
    disciplina = h['disciplina']
    tem_imagem = bool(item.get('image_urls'))
    if disciplina == 'OUTRA':
        return {'status': STATUS_FORA, 'status_se_programa_aprovado': STATUS_FORA, 'motivo': h.get('motivo', ''), 'subtopico_status': ''}
    motivos = []
    if disciplina == 'AMBIGUA':
        motivos.append(h.get('motivo') or 'disciplina ambígua entre Física e outra matéria')
    else:
        if tem_imagem:
            motivos.append('imagem não lida / dependência de figura')
        if h.get('motivo'):
            motivos.append(h['motivo'])
        if h.get('confianca') != 'alta':
            motivos.append('confiança média')
    condicional = STATUS_REVISAO if motivos else STATUS_ACEITA
    v1, v2 = h.get('voto_ordem_1') or '', h.get('voto_ordem_2') or ''
    if condicional == STATUS_ACEITA and v1 and v1 == v2 and v1 == (h.get('subtopico_sugerido') or v1):
        sub_status = STATUS_ACEITA
    elif disciplina == 'FISICA':
        sub_status = STATUS_PENDENTE + ' (sem votação consistente do modelo local)'
    else:
        sub_status = ''
    regra = condicional
    motivo = '; '.join(motivos)
    if not programa_da_edicao:
        regra = STATUS_REVISAO
        motivo = '; '.join([MOTIVO_PROGRAMA] + motivos)
    return {'status': regra, 'status_se_programa_aprovado': condicional, 'motivo': motivo, 'subtopico_status': sub_status}


def load_hypotheses(path: Path) -> dict:
    with path.open(encoding='utf-8') as fh:
        rows = list(csv.DictReader(fh))
    by_id = {}
    for row in rows:
        if row['question_id'] in by_id:
            raise ValidationError(f"hipótese duplicada para {row['question_id']}")
        by_id[row['question_id']] = row
    return by_id


def proposed_classification(h: dict) -> dict:
    """Classificação no banco: Ciências Naturais > Física > área > tópico do programa."""
    return {
        'subject': BANCO_SUBJECT,
        'topic': BANCO_TOPIC,
        'subtopic': h['area'],
        'subsubtopic': h['topico'],
        'taxonomyPath': [BANCO_SUBJECT, BANCO_TOPIC, h['area'], h['topico']],
    }


def build_review(catalog: list[dict], export: dict, hypotheses: dict, programa_da_edicao: bool = True) -> dict:
    index = catalog_index(catalog)
    items = export['items']
    if len(items) != export['total']:
        raise ValidationError(f"exportação incompleta: {len(items)} de {export['total']}")
    ids = {i['id'] for i in items}
    missing = ids - hypotheses.keys()
    extra = hypotheses.keys() - ids
    if missing or extra:
        raise ValidationError(f'hipóteses sem questão ({len(extra)}) ou questão sem hipótese ({len(missing)})')
    rows = []
    for item in items:
        h = hypotheses[item['id']]
        validate_hypothesis(h, index, item['statement_text'])
        decision = decide(h, item, programa_da_edicao)
        sugestao = ''
        proposta = None
        if h['disciplina'] == 'FISICA':
            proposta = proposed_classification(h)
            sugestao = ' > '.join(proposta['taxonomyPath'])
        rows.append({
            'id': item['id'],
            'edicao': item['exam_name'],
            'ano': item['exam_year'],
            'numero': (item.get('raw_payload') or {}).get('numero'),
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'enunciado_resumido': normalize(item['statement_text'])[:220],
            'classificacao_atual': ' > '.join(p for p in [item['subject'], item.get('topic'), item.get('subtopic'), item.get('subsubtopic')] if p),
            'competencias_atuais': ' ; '.join(item.get('competencias') or []),
            'disciplina_identificada': h['disciplina'],
            'nova_sugestao': sugestao,
            'banco_subject': proposta['subject'] if proposta else '',
            'banco_topic': proposta['topic'] if proposta else '',
            'banco_subtopic': proposta['subtopic'] if proposta else '',
            'banco_subsubtopic': proposta['subsubtopic'] if proposta else '',
            'item_fino_hipotese': h.get('subtopico_sugerido', '') if proposta else '',
            'confianca': h.get('confianca', ''),
            'evidencia': normalize(h.get('evidencia', '')),
            'status': decision['status'],
            'status_se_programa_aprovado': decision['status_se_programa_aprovado'],
            'subtopico_status': decision['subtopico_status'],
            'motivo': decision['motivo'],
            'fonte_programa': f'{FONTE_PROGRAMA}; {DECISAO_PROGRAMA}' if programa_da_edicao else FONTE_PROGRAMA,
        })
    return {'rows': rows, 'counts': counts(rows, export['total'])}


def application_plan(review_rows: list[dict], export: dict) -> dict:
    """Plano para o script de aplicação: só tópicos aceitos, com o estado esperado no banco."""
    by_id = {i['id']: i for i in export['items']}
    changes = []
    for row in review_rows:
        if row['status'] != STATUS_ACEITA:
            continue
        item = by_id[row['id']]
        changes.append({
            'id': row['id'],
            'expected': {
                'subject': item['subject'], 'topic': item.get('topic'), 'subtopic': item.get('subtopic'),
                'subsubtopic': item.get('subsubtopic'), 'contentHash': item.get('content_hash'),
            },
            'proposed': {
                'subject': row['banco_subject'], 'topic': row['banco_topic'], 'subtopic': row['banco_subtopic'],
                'subsubtopic': row['banco_subsubtopic'],
                'taxonomyPath': [row['banco_subject'], row['banco_topic'], row['banco_subtopic'], row['banco_subsubtopic']],
            },
        })
    # Mesmo formato do JSON.stringify com chaves ordenadas, para o script TS conferir o sha256.
    payload = json.dumps(changes, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return {'source': f'{FONTE_PROGRAMA}; {DECISAO_PROGRAMA}', 'sha256': hashlib.sha256(payload).hexdigest(), 'changes': changes}


def counts(rows: list[dict], total: int) -> dict:
    by_status = Counter(r['status'] for r in rows)
    by_cond = Counter(r['status_se_programa_aprovado'] for r in rows)
    fisica = [r for r in rows if r['disciplina_identificada'] == 'FISICA']
    result = {
        'total_banco': total,
        'total_com_status': len(rows),
        'reconcilia': len(rows) == total and sum(by_status.values()) == total,
        'por_disciplina': dict(Counter(r['disciplina_identificada'] for r in rows)),
        'por_status': dict(by_status),
        'por_status_se_programa_aprovado': dict(by_cond),
        'fisica_por_area': dict(Counter(r['banco_subtopic'] for r in fisica)),
        'fisica_por_topico': dict(Counter(f"{r['banco_subtopic']} > {r['banco_subsubtopic']}" for r in fisica)),
        'fisica_por_item_fino_hipotese': dict(Counter(
            f"{r['banco_subtopic']} > {r['banco_subsubtopic']} > {r['item_fino_hipotese'] or '(pendente)'}" for r in fisica)),
        'aceitas_por_area': dict(Counter(r['banco_subtopic'] for r in fisica if r['status'] == STATUS_ACEITA)),
        'aceitas_por_topico': dict(Counter(f"{r['banco_subtopic']} > {r['banco_subsubtopic']}" for r in fisica if r['status'] == STATUS_ACEITA)),
        'por_edicao': dict(Counter(f"{r['ano']}" for r in rows)),
        'fisica_por_edicao': dict(Counter(f"{r['ano']}" for r in fisica)),
    }
    if not result['reconcilia']:
        raise ValidationError('contagens não reconciliam com o total do banco')
    return result


def blind_sample(export: dict, hypotheses: dict) -> tuple[list[dict], str]:
    """Amostra cega: todas as questões de Física ou ambíguas, sem sugestões nem classificação atual."""
    sample = []
    for item in export['items']:
        if hypotheses[item['id']]['disciplina'] in {'FISICA', 'AMBIGUA'}:
            alts = item.get('alternatives') or []
            sample.append({
                'id': item['id'],
                'ano': item['exam_year'],
                'numero': (item.get('raw_payload') or {}).get('numero'),
                'tem_imagem': 'sim' if item.get('image_urls') else 'não',
                'enunciado': normalize(item['statement_text']),
                'alternativas': ' | '.join(normalize(a.get('text') or a.get('texto') or '') if isinstance(a, dict) else normalize(str(a)) for a in alts),
                'ref_disciplina': '', 'ref_area': '', 'ref_topico': '', 'ref_subtopico': '',
            })
    payload = json.dumps(sample, ensure_ascii=False, sort_keys=True).encode('utf-8')
    return sample, hashlib.sha256(payload).hexdigest()


def write_csv(path: Path, rows: list[dict]) -> None:
    with path.open('w', encoding='utf-8', newline='') as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == 'catalogo':
        catalog = parse_programa(Path(argv[1]).read_text(encoding='utf-8'))
        write_csv(Path(argv[2]), catalog_rows(catalog))
        print(f'catálogo: {len(catalog)} itens')
        return 0
    if len(argv) >= 5 and argv[0] == 'revisao':
        catalog = parse_programa(Path(argv[1]).read_text(encoding='utf-8'))
        export = json.loads(Path(argv[2]).read_text(encoding='utf-8'))
        hypotheses = load_hypotheses(Path(argv[3]))
        out = Path(argv[4])
        out.mkdir(parents=True, exist_ok=True)
        review = build_review(catalog, export, hypotheses)
        write_csv(out / 'revisao.csv', review['rows'])
        (out / 'revisao.json').write_text(json.dumps(review['rows'], ensure_ascii=False, indent=1), encoding='utf-8')
        (out / 'contagens.json').write_text(json.dumps(review['counts'], ensure_ascii=False, indent=1), encoding='utf-8')
        plan = application_plan(review['rows'], export)
        (out / 'plano-aplicacao.json').write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding='utf-8')
        write_csv(out / 'catalogo-fisica-iff.csv', catalog_rows(catalog))
        sample, digest = blind_sample(export, hypotheses)
        write_csv(out / 'amostra-cega-qa1.csv', sample)
        (out / 'amostra-cega-qa1.sha256').write_text(f'{digest}  amostra-cega-qa1 (JSON canônico das linhas)\n', encoding='utf-8')
        print(json.dumps(review['counts'], ensure_ascii=False))
        print(f'amostra cega: {len(sample)} questões, sha256 {digest}')
        return 0
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
