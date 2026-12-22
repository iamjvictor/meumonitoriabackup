"""Gera trabalho/lotes/AAAA/pacote.md: o que a produção tem hoje em cada questão, ao lado dos sinais automáticos."""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from comum import REL, TRAB, EDICOES
prod = {x['provider_question_id']: x for x in json.load(open(os.path.join(REL, 'entrada', 'producao-readonly.json')))['items']}
for ano in [int(a) for a in sys.argv[1:]] or list(EDICOES):
    seg = json.load(open(os.path.join(TRAB, 'lotes', str(ano), 'segmentos.json')))
    out = [f'# Lote {ano}: estado atual na produção (leitura de {os.path.basename(REL)}/entrada/producao-readonly.json)\n',
           'Imagens atuais em `entrada/imagens-atuais/<pid>-N.ext` (N = posição em image_urls). Páginas anotadas em `trabalho/lotes/%d/anot/`.\n' % ano,
           'Sinais automáticos são pistas, não decisão: "faltam" = palavras da página ausentes na produção; "sobram" = palavras da produção que não existem em lugar nenhum do texto da edição (texto de figura, rótulo azul ou invenção).\n']
    for q in seg['questoes']:
        x = prod[q['pid']]
        out.append(f"\n---\n## {q['pid']} (páginas {q['paginas']}, gabarito {x['correct_answer']}, status {x['status']})\n")
        out.append(f"- Imagens atuais ({len(x['image_urls'])}): {', '.join(q['imagens_atuais']) or 'nenhuma'}")
        out.append(f"- Candidatas detectadas no trecho: {', '.join(c['id'] + ' ' + str(c['bbox']) for c in q['candidatas']) or 'nenhuma'}")
        if q['contexto_compartilhado']:
            out.append(f"- Contexto compartilhado: {[(c['page'], c['linha']) for c in q['contexto_compartilhado']]}")
        out.append(f"- Semelhança de texto: {q['texto_semelhanca']}; faltam: {q['faltam_na_producao'][:8]}; sobram: {q['sobram_na_producao'][:8]}")
        out.append(f"- Rótulos azuis no trecho: {q['rotulos_azuis_no_segmento']}; alternativas vazias: {q['alternativas_vazias']}")
        out.append('\n**statement_html atual:**\n```html\n' + x['statement_html'] + '\n```')
        out.append('**alternativas atuais:**\n```json\n' + json.dumps([{a['label']: a['text']} for a in x['alternatives']], ensure_ascii=False) + '\n```')
        out.append('**texto da página (camada de texto' + (', OCR' if ano == 2019 else '') + '; rótulos azuis e textos dentro de figuras candidatas excluídos):**\n```\n' + q['texto_pagina'] + '\n```')
    open(os.path.join(TRAB, 'lotes', str(ano), 'pacote.md'), 'w').write('\n'.join(out) + '\n')
    print(ano, 'ok')
