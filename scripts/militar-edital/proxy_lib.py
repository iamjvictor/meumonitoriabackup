"""Classificação por edital-proxy das questões sem edital do ano. Regras (Tech Lead):
1) proxy = programa da mesma escola/concurso/modalidade da edição mais próxima em anos; empate => a POSTERIOR; registra edicao_proxy e distancia_anos;
2) estabilidade: o tópico/subtópico só pode ser aceito se a mesma linha (normalizada) existir em >=2 edições disponíveis da família, ou em 1 quando ela é a única;
3) decisão aceito_proxy (distinta de aceito) ou revisao_humana, sempre com motivo; fonte 'edital_proxy', confiança no máximo 'média'."""
import re
from escala_lib import program_for, build_program, read_csv, fold, program_key

ANOS = range(2000, 2031)
LONGE = 8  # distância (anos) acima da qual se avisa

def _synth(escola, edicao, esp=''): return dict(estado='vinculado', escola=escola, edicao_edital=edicao, especialidade=esp)

def _linhas(v):
    prog = build_program(read_csv(v['csv']), v)
    return prog, sum(len(x) for x in prog.values())

def _manual(csvname, prefixo, esp, escola, rotulo):
    """Edições que o program_for não cobre (ex.: CFOAV 2027, CPCAR 2025): resolve pelo prefixo real do título no CSV."""
    from escala_lib import _first, _edicoes
    esps = [esp] if esp else _geral_esps(csvname, prefixo)
    p = _first([csvname], [prefixo], esps)
    return dict(p, escola=escola, edicao_edital=rotulo) if p else None

def _geral_esps(csvname, prefixo):
    """Especialidade comum/geral da edição (título começa por `prefixo`): nunca Música/Saúde/especialidades técnicas."""
    from escala_lib import _edicoes
    cand = [b for a, b in _edicoes(csvname) if a.startswith(prefixo)]
    ok = [b for b in cand if re.search(r'comum|geral|mesmo exame', b, re.I) and not re.search(r'm[uú]sic|sa[uú]de|enferm', b, re.I)]
    return ok or cand

# família -> (escola, gerador do rótulo de edição por ano, especialidade, extras manuais [(ano, csv, prefixo, esp, rotulo)])
FAMILIAS = {
    'CFOAV': ('AFA', lambda y: f'CFOAV {y}', '', [(2027, 'aeronautica.csv', '2027 (IE 2027', 'Aviador/Intendente/Infantaria (mesmo exame)', 'CFOAV 2027')]
              + [(y, 'aeronautica.csv', f'CFOAV {y} ', None, f'CFOAV {y}') for y in range(2016, 2023)]),   # 2016–2022: edições novas do Júnior (títulos próprios)
    'CPCAR': ('EPCAR', lambda y: f'CPCAR {y}', '', [(2025, 'aeronautica.csv', '2025 (referência', 'Cadetes do Ar (CPCAR)', 'CPCAR 2025')]),
    'CFGS': ('ESA', lambda y: f'CA {y} (CFGS {y + 1})', 'Geral',
             [(y, 'exercito.csv', pref, None, f'CA {y} (CFGS {y + 1})') for y, pref in ((2019, 'CFGS 2020-2021 (CA 2019'), (2020, 'CFGS 2021-2022 (CA 2020'), (2023, 'CFGS 2024-2025 (CA 2023'), (2025, 'CFGS 2026-2027 (CA 2025'))]),
    'ESPCEX': ('EsPCEx', lambda y: f'CA EsPCEx {y}/{(y + 1) % 100:02d}', '', []),
    'IME': ('IME', lambda y: f'CA CFG IME {y}/{(y + 1) % 100:02d}', '', []),
    'ITA': ('ITA', lambda y: f'ITA {y}', '', []),
    'CFSDFN': ('CFN', lambda y: f'C-FSD-FN {y}', '', []),
    'CFN-MUSICO': ('CFN', lambda y: f'C-FSG-MU-CFN {y}', '', []),
    'EFOMM': ('CIAGA', lambda y: f'PS EFOMM {y}', '', []),
}
ESCOLA_FAMILIA = {'AFA': 'CFOAV', 'EPCAR': 'CPCAR', 'ESA': 'CFGS', 'EsPCEx': 'ESPCEX', 'IME': 'IME', 'ITA': 'ITA', 'CFN': 'CFSDFN', 'CIAGA': 'EFOMM'}

_cache = {}; _building = False
def programa_real(row):
    """program_for das edições novas (rodada 4: CFOAV 2016–22, ESA CA 2019/20/23/25 …): mesmo rótulo de edição das famílias do proxy. None se não há."""
    if _building or row.get('estado') != 'vinculado': return None
    ed, esc = row['edicao_edital'], row['escola']
    for fam, (escola, fmt, esp, extras) in FAMILIAS.items():
        if escola != esc: continue
        if esc == 'ESA' and row.get('especialidade', '') not in ('Geral', ''): continue
        for y, v, _ in edicoes(fam):
            if fmt(y) == ed: return dict(v, escola=esc, edicao_edital=ed)
    return None

def edicoes(familia):
    """[(ano, v, catálogo {disc:[{registro,texto}]})] das edições disponíveis da família, em ordem de ano."""
    global _building
    if familia in _cache: return _cache[familia]
    escola, fmt, esp, extras = FAMILIAS[familia]; out = {}; _building = True
    for y in ANOS:
        v = program_for(_synth(escola, fmt(y), esp))
        if v:
            prog, n = _linhas(v)
            if n: out[y] = (y, v, prog)
    for y, c, pref, e, rot in extras:
        v = _manual(c, pref, e, escola, rot)
        if v and y not in out:
            prog, n = _linhas(v)
            if n: out[y] = (y, v, prog)
    _building = False
    _cache[familia] = [out[y] for y in sorted(out)]
    return _cache[familia]

def mais_proxima(ano, anos):
    """Edição mais próxima em anos; no empate, a posterior. -> (ano_edicao, distancia) ou None."""
    if not anos: return None
    best = min(anos, key=lambda y: (abs(y - ano), -y))
    return best, abs(best - ano)

def chave_linha(texto): return re.sub(r'\s+', ' ', fold(texto)).strip()

def estabilidade(familia):
    """{chave normalizada da linha: nº de edições disponíveis da família em que existe}."""
    cont = {}
    for _, _, prog in edicoes(familia):
        for k in {chave_linha(x['texto']) for xs in prog.values() for x in xs}: cont[k] = cont.get(k, 0) + 1
    return cont

def estavel(familia, texto_linha, cont=None):
    cont = cont if cont is not None else estabilidade(familia)
    n_ed = len(edicoes(familia)); n = cont.get(chave_linha(texto_linha), 0)
    return n >= 2 or (n_ed == 1 and n >= 1)

def familia_da_questao(escola, prova, especialidade, familia_vinculo):
    """Família/concurso da questão. Músico do CFN e ESA Músico/Saúde têm modalidade própria."""
    f = (familia_vinculo or '').strip().upper()
    if escola == 'CFN': return 'CFN-MUSICO' if (f == 'CFN-MUSICO' or 'sargentos músicos' in prova.lower() or 'músico' in prova.lower()) else 'CFSDFN'
    return ESCOLA_FAMILIA.get(escola)

def modalidade_ok(escola, prova, especialidade):
    """ESA: só a modalidade Geral tem programa proxy; Músico/Saúde ficam pendentes."""
    if escola != 'ESA': return True
    t = f'{prova} {especialidade}'.lower()
    return not any(x in t for x in ('músico', 'musico', 'saúde', 'saude', 'enfermagem'))

def escolher(escola, ano, prova, especialidade, familia_vinculo):
    """-> dict(familia, edicao_ano, distancia, v, longe) ou (None, motivo)."""
    fam = familia_da_questao(escola, prova, especialidade, familia_vinculo)
    if not fam: return None, f'escola sem família de proxy ({escola})'
    if not modalidade_ok(escola, prova, especialidade): return None, 'modalidade sem programa de edital disponível (ESA Músico/Saúde)'
    eds = edicoes(fam)
    if not eds: return None, f'nenhuma edição disponível para {fam}'
    ano_i = int(ano)
    y, d = mais_proxima(ano_i, [e[0] for e in eds])
    ed = next(e for e in eds if e[0] == y)
    return dict(familia=fam, edicao_ano=y, distancia=d, v=ed[1], longe=d > LONGE), ''
