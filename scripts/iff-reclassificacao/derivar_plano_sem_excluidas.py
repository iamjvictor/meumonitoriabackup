"""Gera um plano derivado sem as questões excluídas, sem editar o original.

Uso: python3 derivar_plano_sem_excluidas.py ORIGINAL.json SAIDA.json ID[,ID...] "motivo"
"""
import hashlib
import json
import sys


def digest(changes):
    payload = json.dumps(changes, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(payload).hexdigest()


def derivar(original, excluir, motivo, original_file_sha):
    if digest(original['changes']) != original['sha256']:
        raise SystemExit('Plano original alterado: sha256 não confere.')
    ids = {c['id'] for c in original['changes']}
    faltando = set(excluir) - ids
    if faltando:
        raise SystemExit(f'IDs a excluir não estão no plano: {sorted(faltando)}')
    changes = [c for c in original['changes'] if c['id'] not in set(excluir)]
    return {
        'source': original['source'],
        'derivedFrom': {
            'sha256': original['sha256'],
            'fileSha256': original_file_sha,
            'excluded': sorted(excluir),
            'reason': motivo,
        },
        'sha256': digest(changes),
        'changes': changes,
    }


if __name__ == '__main__':
    origem, saida, ids, motivo = sys.argv[1], sys.argv[2], sys.argv[3].split(','), sys.argv[4]
    raw = open(origem, 'rb').read()
    plano = derivar(json.loads(raw), ids, motivo, hashlib.sha256(raw).hexdigest())
    with open(saida, 'w', encoding='utf-8') as fh:
        json.dump(plano, fh, ensure_ascii=False, indent=2)
        fh.write('\n')
    print(json.dumps({'original': len(json.loads(raw)['changes']), 'derivado': len(plano['changes']), 'sha256': plano['sha256']}))
