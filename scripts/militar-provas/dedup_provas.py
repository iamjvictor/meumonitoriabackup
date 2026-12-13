"""E4: deduplicação do staging contra o banco atual (itens.jsonl) e as questões do QConcursos já coletadas.

Régua calibrada no piloto (ITA 2017 × banco ITA 2016, que é a mesma prova): sequências de 3 palavras sem acento do
ENUNCIADO extraído; casa quando ≥60% delas aparecem num item do banco (enunciado + alternativas). Enunciado curto (<8
sequências) soma as alternativas. Com 8 palavras e alternativas a régua perdia questões de fórmula (o banco formata
diferente). No QC, que guarda só o início do enunciado, o denominador é o menor dos dois textos e o trecho do QC precisa
de ≥8 sequências. Nada é apagado: a questão
duplicada fica no staging com status_dedup e o id/código encontrado.
"""
from __future__ import annotations

import glob
import json
import os
import re
import unicodedata

N = 3
MIN_OWN = 8
PROVA_SHARE = 0.3
MIN_SHARE = 0.6
MIN_SHINGLES = 3


def words(text: str) -> list[str]:
    folded = ''.join(c for c in unicodedata.normalize('NFKD', text or '') if not unicodedata.combining(c)).lower()
    return re.findall(r'[0-9a-z]+', folded)


def shingles(text: str, n: int = N) -> set[str]:
    ws = words(text)
    return {' '.join(ws[i:i + n]) for i in range(len(ws) - n + 1)}


def question_text(record: dict) -> str:
    alts = record.get('alternativas') or {}
    if isinstance(alts, dict):
        alts = ' '.join(alts.values())
    elif isinstance(alts, list):
        alts = ' '.join(a.get('text', '') if isinstance(a, dict) else str(a) for a in alts)
    return f"{record.get('enunciado') or record.get('statement_text') or record.get('enun') or ''} {alts}"


class Index:
    def __init__(self) -> None:
        self.by_shingle: dict[str, set[str]] = {}
        self.size: dict[str, int] = {}
        self.group: dict[str, str] = {}  # chave → prova (exam_name|ano) para o casamento por prova

    def add(self, key: str, text: str) -> None:
        own = shingles(text)
        self.size[key] = self.size.get(key, 0) + len(own)
        for sh in own:
            self.by_shingle.setdefault(sh, set()).add(key)

    def best(self, text: str, truncated_index: bool = False) -> tuple[str | None, float, int]:
        own = shingles(text)
        if len(own) < MIN_SHINGLES:
            return None, 0.0, len(own)
        hits: dict[str, int] = {}
        for sh in own:
            for key in self.by_shingle.get(sh, ()):
                hits[key] = hits.get(key, 0) + 1
        if not hits:
            return None, 0.0, len(own)

        def share(key: str, count: int) -> float:
            if truncated_index:
                return count / max(1, min(len(own), self.size[key])) if self.size[key] >= MIN_OWN else 0.0
            return count / len(own)
        scored = sorted(((share(key, count), key) for key, count in hits.items()), key=lambda item: (-item[0], item[1]))
        value, key = scored[0]
        return key, round(min(1.0, value), 3), len(own)


def probe_text(record: dict) -> str:
    """Enunciado; se curto, com as alternativas."""
    stem = record.get('enunciado', '')
    return stem if len(shingles(stem)) >= MIN_OWN else question_text(record)


def load_bank(path: str) -> Index:
    index = Index()
    with open(path, encoding='utf-8') as handle:
        for line in handle:
            item = json.loads(line)
            index.add(item['id'], question_text(item))
            index.group[item['id']] = f"{item.get('exam_name')}|{item.get('exam_year')}"
    return index


def load_qc(directory: str) -> Index:
    index = Index()
    for path in sorted(glob.glob(os.path.join(directory, 'qc_*_b*.json'))):
        with open(path, encoding='utf-8') as handle:
            for item in json.load(handle):
                if item.get('q') and item.get('enun'):
                    index.add(item['q'], item['enun'])
    return index


def load_qc_to_bank(path: str) -> dict[str, str]:
    """qc_evidencia_todas.csv: código QC → id do banco (questão do QC que já está no banco)."""
    import csv
    with open(path, encoding='utf-8-sig') as handle:
        return {row['codigo_qc']: row['id'] for row in csv.DictReader(handle, delimiter=';') if row.get('codigo_qc')}


def mark(records: list[dict], bank: Index, qc: Index | None, qc_to_bank: dict[str, str] | None = None) -> dict[str, int]:
    """status_dedup: existe_banco (texto casa com item do banco, ou com questão do QC que o qc_evidencia liga a um id do
    banco), nova_com_qc (está no QC mas não no banco: entra, com o código QC como evidência) ou nova."""
    qc_to_bank = qc_to_bank or {}
    counts = {'nova': 0, 'nova_com_qc': 0, 'existe_banco': 0, 'curta_sem_dedup': 0}
    staged = Index()
    for record in records:
        if record.get('versao_caderno') == 'outro_codigo':
            record['status_dedup'] = 'outro_codigo'
            counts['outro_codigo'] = counts.get('outro_codigo', 0) + 1
            continue
        key, share, total = bank.best(probe_text(record))
        record['dedup_banco'] = {'id': key, 'score': share} if key else None
        qc_key, qc_share = (None, 0.0)
        if qc is not None:
            # QC guarda só o início do enunciado: compara pelo enunciado.
            qc_key, qc_share, _ = qc.best(probe_text(record), truncated_index=True)
        record['dedup_qc'] = {'codigo': qc_key, 'score': qc_share, 'id_banco': qc_to_bank.get(qc_key)} if qc_key else None
        qc_hit = bool(qc_key) and qc_share >= MIN_SHARE
        if total < MIN_SHINGLES:
            status = 'curta_sem_dedup'
        elif (key and share >= MIN_SHARE) or (qc_hit and qc_key in qc_to_bank):
            status = 'existe_banco'
        elif qc_hit:
            status = 'nova_com_qc'
        else:
            status = 'nova'
        if status in ('nova', 'nova_com_qc'):
            # repetida dentro do próprio staging (ex.: Português comum do EAGS em todas as especialidades)
            twin, twin_share, _ = staged.best(probe_text(record))
            if twin and twin_share >= 0.8:
                status = 'repetida_no_staging'
                record['dedup_staging'] = {'id_staging': twin, 'score': twin_share}
            else:
                staged.add(record['id_staging'], question_text(record))
        record['status_dedup'] = status
        counts[status] = counts.get(status, 0) + 1
    # 2ª passada, por prova: se ≥50% da prova do staging casou com uma mesma prova do banco, as demais questões cujo melhor
    # item é dessa prova e com ≥30% de sequências também são duplicata (fórmulas formatadas de outro jeito no banco).
    by_prova: dict[tuple, list[dict]] = {}
    for record in records:
        by_prova.setdefault((record.get('escola'), record.get('concurso_edicao'), record.get('dia_codigo')), []).append(record)
    for group in by_prova.values():
        group = [r for r in group if r['status_dedup'] != 'outro_codigo']
        matched = [bank.group.get(r['dedup_banco']['id']) for r in group if r['status_dedup'] == 'existe_banco']
        if not matched:
            continue
        top, n = max(sorted(set(matched)), key=matched.count), 0
        if matched.count(top) * 2 < len(group):
            continue
        for record in group:
            d = record['dedup_banco']
            if record['status_dedup'] in ('nova', 'nova_com_qc') and d and d['score'] >= PROVA_SHARE and bank.group.get(d['id']) == top:
                counts[record['status_dedup']] -= 1
                record['status_dedup'] = 'existe_banco'
                record['dedup_criterio'] = 'prova casada'
                counts['existe_banco'] += 1
            elif record['status_dedup'] in ('nova', 'nova_com_qc'):
                record['dedup_criterio'] = 'prova já está no banco: conferir se é duplicata'
                counts['conferir'] = counts.get('conferir', 0) + 1
    return counts
