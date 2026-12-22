"""Reclassificação das questões de Língua Portuguesa do IFF pela lista enviada em 22/12/2026.

Lê o catálogo da especificação (4 áreas, 15 itens, com a apostila de cada área e a linha da lista original),
valida as decisões da leitura integral das 120 questões e gera:
  - catalogo.csv
  - revisao.csv / revisao.json
  - contagens.json (por área, item e edição; aproximações à parte; reconciliação 120 = aceitas + revisão)
  - plano-aplicacao.json (sha256 compatível com o script TS reclassify-iff-portuguese.ts)
  - amostra-cega/amostra-cega-qa1.{csv,json,sha256} (as 120, sem classificação)

Regras (spec 22/12/2026): só itens da lista; nenhuma questão sem item; assunto fora da lista vai para o item
mais próximo com aproximação e motivo individual; revisão humana só para questão ilegível ou incompleta,
sempre com item sugerido; gêneros sempre em "Tipologia e gêneros textuais" (Apostila 1).

Não acessa nem altera o banco de dados.
"""
from __future__ import annotations

import csv
import hashlib
import json
import re
import runpy
import sys
import unicodedata
from collections import Counter
from pathlib import Path

ESCOLA = 'Instituto Federal Fluminense'
MODALIDADE = 'Cursos Técnicos Integrados (programa único IFF)'
ESPECIALIDADE = 'Geral'
FONTE_LISTA = 'lista enviada pelo usuário 22/12/2026'
DECISAO = (
    'decisão do usuário 22/12/2026 (todas as questões de Língua Portuguesa só nos itens da lista): '
    'Língua Portuguesa > área > item'
)
MATERIA = 'Língua Portuguesa'
EXPECTED_AREAS = 4
EXPECTED_ITEMS = 15
EXPECTED_TOTAL = 120
# Item duplicado na lista: fica no catálogo com zero questões (regra de fronteira da spec).
ITEM_SEM_USO = 'Revisão gêneros e tipos textuais'

STATUS_ACEITA = 'aceita'
STATUS_REVISAO = 'revisão humana'

# Códigos curtos usados nos arquivos de decisão da leitura integral.
CODIGOS = {
    'ES': 'Efeitos de sentido',
    'FL': 'Funções/Tipos da linguagem',
    'FG': 'Figuras de linguagem',
    'TG': 'Tipologia e gêneros textuais',
    'VL': 'Variações linguísticas',
    'CP': 'Classes de palavras',
    'FP': 'Formação de palavras',
    'AC': 'Acentuação gráfica',
    'HF': 'Hifenização',
    'RC': 'Relações semânticas das conjunções',
    'RG': 'Revisão gêneros e tipos textuais',
    'IV': 'Intertextualidade/Vozes do texto',
    'TO': 'Termos da oração',
    'IP': 'Informação principal/secundária',
    'CV': 'Concordância verbal e nominal',
}

FORBIDDEN_GENERIC = {
    'dúvida de classificação', 'fora do escopo', 'revisão humana', 'conteúdo fora da lista',
    'não identificado', 'imagem', 'texto truncado', 'aproximação',
}


class ValidationError(Exception):
    pass


def normalize(text: str) -> str:
    text = unicodedata.normalize('NFC', text or '')
    return re.sub(r'\s+', ' ', text).strip()


def _key(text: str) -> str:
    return re.sub(r'\s*/\s*', '/', normalize(text)).lower()


def parse_catalogo(spec: str) -> list[dict]:
    """Lê o catálogo da spec (`1. **Área** (Apostila N): a; b; c`) e liga cada item à linha da lista original
    (`Apostila N: a | b | c`)."""
    lines = spec.splitlines()
    original: dict[str, int] = {}
    for line_no, raw in enumerate(lines, start=1):
        m = re.match(r'^Apostila\s+(\d+):\s*(.+)$', raw.strip())
        if m:
            for it in m.group(2).split('|'):
                original[_key(it)] = line_no
    rows: list[dict] = []
    for raw in lines:
        m = re.match(r'^(\d+)\.\s+\*\*(.+?)\*\*\s+\(Apostila\s+(\d+)\):\s*(.+)$', raw.strip())
        if not m:
            continue
        ordem, area, apostila, itens = m.groups()
        for posicao, it in enumerate(itens.split(';'), start=1):
            item = normalize(it)
            if _key(item) not in original:
                raise ValidationError(f'item do catálogo não está na lista original: {item!r}')
            rows.append({
                'area': normalize(area), 'item': item, 'apostila': int(apostila),
                'ordem_area': int(ordem), 'posicao': posicao, 'linha': original[_key(item)],
            })
    areas = {r['area'] for r in rows}
    if len(areas) != EXPECTED_AREAS or len(rows) != EXPECTED_ITEMS:
        raise ValidationError(
            f'catálogo deve ter {EXPECTED_AREAS} áreas e {EXPECTED_ITEMS} itens; lido {len(areas)} e {len(rows)}'
        )
    if len({r['item'] for r in rows}) != len(rows):
        raise ValidationError('catálogo com item repetido')
    if set(CODIGOS.values()) != {r['item'] for r in rows}:
        raise ValidationError('códigos curtos não batem com o catálogo')
    return rows


def catalog_rows(catalog: list[dict], used_items: set[str]) -> list[dict]:
    return [
        {
            'escola': ESCOLA,
            'edicao': '2010–2020 e 2023 (todas as edições)',
            'modalidade': MODALIDADE,
            'especialidade': ESPECIALIDADE,
            'materia': MATERIA,
            'apostila': e['apostila'],
            'area': e['area'],
            'item': e['item'],
            'banco_subject': MATERIA,
            'banco_topic': e['area'],
            'banco_subtopic': e['item'],
            'banco_subsubtopic': '',
            'questoes_previstas': 'sim' if e['item'] in used_items else 'não (nó não será criado)',
            'observacao': (
                'item duplicado na lista; gêneros vão para "Tipologia e gêneros textuais" (Apostila 1)'
                if e['item'] == ITEM_SEM_USO else 'área = topic, item = subtopic; subsubtopic vazio'
            ),
            'fonte': f"{FONTE_LISTA} (linha {e['linha']}, Apostila {e['apostila']}, item {e['posicao']})",
            'confianca': 'alta',
        }
        for e in catalog
    ]


def alternatives_text(item: dict) -> list[str]:
    return [normalize(a.get('text') or '') for a in (item.get('alternatives') or []) if isinstance(a, dict)]


def evidence_source(evidencia: str, item: dict) -> str | None:
    ev = normalize(evidencia)
    if not ev:
        return None
    if ev in normalize(item['statement_text']):
        return 'enunciado'
    if any(ev in alt for alt in alternatives_text(item)):
        return 'alternativa'
    return None


def is_generic(motivo: str, minimum: int) -> bool:
    m = normalize(motivo).lower()
    return not m or m in FORBIDDEN_GENERIC or len(m) < minimum


def load_decisions(decisoes_dir: Path) -> dict[str, dict]:
    """Lê decisoes/d<ano>.py. Cada D: (questao, codigo, aproximacao, evidencia, justificativa[, revisao_motivo])."""
    out: dict[str, dict] = {}
    files = sorted(decisoes_dir.glob('d*.py'))
    if not files:
        raise ValidationError('nenhum arquivo de decisão encontrado')
    for path in files:
        for entry in runpy.run_path(str(path))['D']:
            if len(entry) not in (5, 6):
                raise ValidationError(f'{path.name}: decisão com formato inválido: {entry[:1]}')
            questao, codigo, aprox, evidencia, justificativa = entry[:5]
            if questao in out:
                raise ValidationError(f'decisão duplicada para {questao}')
            if codigo not in CODIGOS:
                raise ValidationError(f'{questao}: código de item desconhecido {codigo!r}')
            if not isinstance(aprox, bool):
                raise ValidationError(f'{questao}: aproximacao deve ser booleano')
            out[questao] = {
                'codigo': codigo, 'aproximacao': aprox, 'evidencia': evidencia,
                'justificativa': justificativa, 'revisao': entry[5] if len(entry) == 6 else '',
                'arquivo': path.name,
            }
    return out


def question_key(item: dict) -> str:
    numero = (item.get('raw_payload') or {}).get('numero')
    return f"{item['exam_year']}-Q{int(numero):02d}"


def build_review(catalog: list[dict], export: dict, decisions: dict[str, dict]) -> dict:
    by_item = {e['item']: e for e in catalog}
    items = export['items']
    if len(items) != export['total'] or export['total'] != EXPECTED_TOTAL:
        raise ValidationError(f"exportação deve ter {EXPECTED_TOTAL} questões; tem {len(items)} de {export['total']}")
    keys = {question_key(i): i for i in items}
    if len(keys) != len(items):
        raise ValidationError('numeração repetida no export')
    if set(keys) != set(decisions):
        faltando = sorted(set(keys) - set(decisions))
        extras = sorted(set(decisions) - set(keys))
        raise ValidationError(f'decisões divergentes do export: faltando={faltando[:5]}, extras={extras[:5]}')

    vistos: Counter[str] = Counter()
    rows = []
    for key in sorted(keys):
        item = keys[key]
        d = decisions[key]
        nome_item = CODIGOS[d['codigo']]
        if nome_item == ITEM_SEM_USO:
            raise ValidationError(f'{key}: gêneros vão para "Tipologia e gêneros textuais", não para {ITEM_SEM_USO!r}')
        entry = by_item[nome_item]
        justificativa = normalize(d['justificativa'])
        if is_generic(justificativa, 40):
            raise ValidationError(f'{key}: justificativa genérica ou curta')
        if d['aproximacao'] and 'aproxima' not in justificativa.lower() and 'regra de fronteira' not in justificativa.lower():
            raise ValidationError(f'{key}: aproximação exige motivo individual que explique a aproximação')
        evidencia = normalize(d['evidencia'])
        origem = evidence_source(evidencia, item)
        if len(evidencia) < 8 or origem is None:
            raise ValidationError(f'{key}: evidência {evidencia!r} não é trecho literal do enunciado/alternativas')
        status = STATUS_REVISAO if d['revisao'] else STATUS_ACEITA
        if status == STATUS_REVISAO and is_generic(d['revisao'], 40):
            raise ValidationError(f'{key}: revisão humana exige motivo concreto de ilegibilidade/incompletude')
        vistos[justificativa] += 1
        cur = [item['subject'], item.get('topic'), item.get('subtopic'), item.get('subsubtopic')]
        rows.append({
            'id': item['id'],
            'questao': key,
            'edicao': item['exam_name'],
            'ano': str(item['exam_year']),
            'numero': (item.get('raw_payload') or {}).get('numero'),
            'status_no_banco': item['status'],
            'gabarito': item.get('correct_answer') or '',
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'imagem_verificada': 'sim (vista na leitura integral)' if item.get('image_urls') else '',
            'enunciado_resumido': normalize(item['statement_text'])[-240:],
            'classificacao_atual': ' > '.join(str(p) for p in cur if p),
            'nova_sugestao': f"{MATERIA} > {entry['area']} > {entry['item']}",
            'apostila': entry['apostila'],
            'banco_subject': MATERIA,
            'banco_topic': entry['area'],
            'banco_subtopic': entry['item'],
            'linha_lista': entry['linha'],
            'aproximacao': 'sim' if d['aproximacao'] else 'não',
            'evidencia': evidencia,
            'evidencia_origem': origem,
            'justificativa': justificativa,
            'status': status,
            'motivo_revisao': normalize(d['revisao']),
            'fonte': f"{FONTE_LISTA} (linha {entry['linha']}); {DECISAO}",
        })
    repetidos = [m for m, n in vistos.items() if n > 1]
    if repetidos:
        raise ValidationError(f'justificativas repetidas (devem ser individuais): {repetidos[:2]}')
    return {'rows': rows, 'counts': compute_counts(rows, export, catalog)}


def compute_counts(rows: list[dict], export: dict, catalog: list[dict]) -> dict:
    validos = {(e['area'], e['item']) for e in catalog}
    fora = [r['questao'] for r in rows if (r['banco_topic'], r['banco_subtopic']) not in validos]
    if fora:
        raise ValidationError(f'itens fora do catálogo: {fora}')
    sem_item = [r['questao'] for r in rows if not r['banco_subtopic']]
    if sem_item:
        raise ValidationError(f'questões sem item: {sem_item}')
    aceitas = [r for r in rows if r['status'] == STATUS_ACEITA]
    revisao = [r for r in rows if r['status'] == STATUS_REVISAO]
    aprox = [r for r in rows if r['aproximacao'] == 'sim']
    total = export['total']
    if len(rows) != total or len(aceitas) + len(revisao) != total:
        raise ValidationError('contagens não reconciliam: total ≠ aceitas + revisão humana')

    def por_item(rs):
        c = Counter(r['banco_subtopic'] for r in rs)
        return {e['item']: c.get(e['item'], 0) for e in catalog}

    def por_area(rs):
        c = Counter(r['banco_topic'] for r in rs)
        return {e['area']: c.get(e['area'], 0) for e in {x['area']: x for x in catalog}.values()}

    por_edicao = {}
    for ano in sorted({r['ano'] for r in rows}):
        ed = [r for r in rows if r['ano'] == ano]
        por_edicao[ano] = {
            'total': len(ed),
            'aceitas': sum(1 for r in ed if r['status'] == STATUS_ACEITA),
            'revisao_humana': sum(1 for r in ed if r['status'] == STATUS_REVISAO),
            'aproximacoes': sum(1 for r in ed if r['aproximacao'] == 'sim'),
            'rejected_no_banco': sum(1 for r in ed if r['status_no_banco'] == 'REJECTED'),
            'por_item': {k: v for k, v in por_item(ed).items() if v},
        }
    return {
        'total_banco': total,
        'reconcilia': True,
        'reconciliacao': {
            'aceitas': len(aceitas), 'revisao_humana': len(revisao), 'total': len(rows),
            'formula': f'{total} = {len(aceitas)} + {len(revisao)}',
        },
        'itens_fora_da_lista': 0,
        'questoes_sem_item': 0,
        'por_area': por_area(rows),
        'por_item': por_item(rows),
        'itens_sem_questao': [k for k, v in por_item(rows).items() if v == 0],
        'aproximacoes': {
            'total': len(aprox),
            'por_item': {k: v for k, v in por_item(aprox).items() if v},
            'questoes': [r['questao'] for r in aprox],
        },
        'revisao_humana': [r['questao'] for r in revisao],
        'por_edicao': por_edicao,
        'por_status_no_banco': dict(Counter(r['status_no_banco'] for r in rows)),
        'questoes_com_imagem': sum(1 for r in rows if r['tem_imagem'] == 'sim'),
        'evidencia_em_alternativa': [r['questao'] for r in rows if r['evidencia_origem'] == 'alternativa'],
        'inventario_iff_por_materia_status': export.get('iffBySubjectStatus', []),
        'numeracao': numbering_check(export),
    }


def numbering_check(export: dict) -> dict:
    """Confere, por edição, se a numeração de Português é contínua e se alguma questão de outra matéria ocupa a
    faixa de Português (indício de questão de Português cadastrada na matéria errada). Só lista."""
    others = export.get('otherSubjects')
    if others is None:
        return {'verificado': False}
    by_year: dict[str, dict] = {}
    for item in export['items']:
        by_year.setdefault(str(item['exam_year']), {'pt': [], 'outras': []})['pt'].append(
            (item.get('raw_payload') or {}).get('numero'))
    for o in others:
        by_year.setdefault(str(o['exam_year']), {'pt': [], 'outras': []})['outras'].append((o['numero'], o['subject']))
    edicoes, suspeitas = {}, []
    for ano, d in sorted(by_year.items()):
        pt = sorted(n for n in d['pt'] if n is not None)
        faixa = (pt[0], pt[-1]) if pt else None
        invasoras = [(n, s) for n, s in d['outras'] if faixa and n is not None and faixa[0] <= n <= faixa[1]]
        suspeitas += [f'{ano}-Q{n} ({s})' for n, s in invasoras]
        edicoes[ano] = {
            'faixa_portugues': f'{faixa[0]}–{faixa[1]}' if faixa else None,
            'questoes_portugues': len(pt),
            'numeracao_continua': bool(pt) and pt == list(range(pt[0], pt[-1] + 1)),
            'outras_materias_na_faixa': len(invasoras),
            'total_prova': len(pt) + len(d['outras']),
        }
    return {
        'verificado': True,
        'total_iff': len(export['items']) + len(others),
        'outras_questoes_iff': len(others),
        'suspeitas': suspeitas,
        'edicoes': edicoes,
    }


def application_plan(rows: list[dict], export: dict) -> dict:
    by_id = {i['id']: i for i in export['items']}
    changes = []
    for row in rows:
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
        'source': f'{FONTE_LISTA}; {DECISAO}',
        'sha256': hashlib.sha256(payload).hexdigest(),
        'changes': changes,
    }


def blind_sample(export: dict) -> tuple[list[dict], list[dict]]:
    """Censo das 120, sem classificação atual nem sugestão."""
    csv_rows, json_rows = [], []
    for item in sorted(export['items'], key=question_key):
        alts = item.get('alternatives') or []
        numero = (item.get('raw_payload') or {}).get('numero')
        csv_rows.append({
            'id': item['id'],
            'questao': question_key(item),
            'ano': item['exam_year'],
            'numero': numero,
            'status_no_banco': item['status'],
            'tem_imagem': 'sim' if item.get('image_urls') else 'não',
            'enunciado': normalize(item['statement_text']),
            'alternativas': ' | '.join(
                f"({a.get('label', '')}) {normalize(a.get('text') or '')}" for a in alts if isinstance(a, dict)
            ),
            'gabarito': item.get('correct_answer') or '',
            'image_urls': ' ; '.join(item.get('image_urls') or []),
            'ref_area': '', 'ref_item': '', 'ref_aproximacao': '', 'ref_status': '',
            'ref_cabe_em_dois_itens': '', 'ref_observacao': '',
        })
        json_rows.append({
            'id': item['id'],
            'questao': question_key(item),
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


def write_blind_sample(export: dict, out_dir: Path) -> dict:
    sample_dir = out_dir / 'amostra-cega'
    sample_dir.mkdir(parents=True, exist_ok=True)
    csv_rows, json_rows = blind_sample(export)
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
    return {'sample_size': len(json_rows), 'sample_json_sha256': sha_json, 'sample_csv_sha256': sha_csv}


def generate_all(spec_path: Path, export_path: Path, decisoes_dir: Path, out_dir: Path) -> dict:
    catalog = parse_catalogo(spec_path.read_text(encoding='utf-8'))
    export = json.loads(export_path.read_text(encoding='utf-8'))
    decisions = load_decisions(decisoes_dir)
    review = build_review(catalog, export, decisions)
    out_dir.mkdir(parents=True, exist_ok=True)
    used = {r['banco_subtopic'] for r in review['rows']}
    write_csv(out_dir / 'catalogo.csv', catalog_rows(catalog, used))
    write_csv(out_dir / 'revisao.csv', review['rows'])
    (out_dir / 'revisao.json').write_text(json.dumps(review['rows'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (out_dir / 'contagens.json').write_text(json.dumps(review['counts'], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    plan = application_plan(review['rows'], export)
    (out_dir / 'plano-aplicacao.json').write_text(json.dumps(plan, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    sample = write_blind_sample(export, out_dir)
    return {
        'reconciliacao': review['counts']['reconciliacao'],
        'aproximacoes': review['counts']['aproximacoes']['total'],
        'por_item': review['counts']['por_item'],
        'plan_changes': len(plan['changes']),
        'plan_sha256': plan['sha256'],
        **sample,
    }


def main(argv: list[str]) -> int:
    if len(argv) == 4:
        print(json.dumps(generate_all(*(Path(a) for a in argv)), ensure_ascii=False, indent=2))
        return 0
    print('Uso: python3 iff_portugues_reclassificacao.py <spec.md> <export.json> <pasta-decisoes> <pasta-saida>')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
