"""Efeito do plano de figuras sobre os planos de reclassificação pendentes (Matemática, Química) e o de Física.
Lê plano.json e os planos de reclassificação; não acessa banco nem rede. Escreve REL/efeito-planos.json."""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from comum import REL

BASE = os.path.dirname(REL)
PLANOS = {
    'matematica': os.path.join(BASE, 'iff-matematica-reclassificacao-20261222', 'plano-aplicacao.json'),
    'quimica': os.path.join(BASE, 'iff-quimica-reclassificacao-20261220', 'plano-aplicacao.json'),
    'fisica': os.path.join(BASE, 'iff-fisica-reclassificacao-20261219', 'plano-aplicacao.json'),
}


def main():
    fig = json.load(open(os.path.join(REL, 'plano.json')))
    prod = {x['id']: x for x in json.load(open(os.path.join(REL, 'entrada', 'producao-readonly.json')))['items']}
    by_id = {c['id']: c for c in fig['changes']}
    out = {}
    for nome, path in PLANOS.items():
        plano = json.load(open(path))
        ids = [c['id'] for c in plano['changes']]
        tocadas = [i for i in ids if i in by_id]
        hash_muda = [i for i in tocadas if by_id[i]['contentHashAfterComTopicoAtual'] != by_id[i]['contentHashBefore']]
        # Estado atual em produção x esperado pelo plano (detecta plano já aplicado ou já desatualizado).
        ja_aplicado = sum(1 for c in plano['changes'] if prod.get(c['id'], {}).get('topic') == c['proposed']['topic'])
        hash_confere = sum(1 for c in plano['changes'] if prod.get(c['id'], {}).get('content_hash') == c['expected']['contentHash'])
        out[nome] = {
            'questoes_no_plano': len(ids), 'tocadas_pelo_plano_de_figuras': len(tocadas),
            'content_hash_muda_se_figuras_primeiro': len(hash_muda),
            'questoes_com_hash_alterado': sorted(by_id[i]['pid'] for i in hash_muda),
            'producao_ja_com_topico_proposto': ja_aplicado, 'producao_com_hash_esperado': hash_confere,
        }
    json.dump(out, open(os.path.join(REL, 'efeito-planos.json'), 'w'), ensure_ascii=False, indent=1)
    for k, v in out.items():
        print(k, {a: b for a, b in v.items() if a != 'questoes_com_hash_alterado'})


if __name__ == '__main__':
    main()
