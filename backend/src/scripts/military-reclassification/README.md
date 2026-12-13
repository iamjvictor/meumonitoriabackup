# Reclassificação militar por ID

A partir de `backend/`, execute a simulação com um diretório de extração privado e um diretório de saída novo.

```sh
node --import tsx src/scripts/military-reclassification/run.ts \
  --entrada /caminho/privado/insumos --saida /caminho/privado/saida \
  --classificador ./src/scripts/military-reclassification/pedagogy.ts \
  --edital /caminho/privado/insumos/edital.csv
```

O diretório de entrada contém `itens.jsonl`, `manifesto-extracao.json`, `manifesto-ids.jsonl` e `triagem.csv`. Use `--somente-origem` para auditar a origem enquanto o módulo pedagógico estiver em preparação. `--edital` aceita múltiplos CSVs e audita o cabeçalho, a confiança declarada e as lacunas. A vinculação de uma linha do edital a uma prova é curada à parte. `--programa-validado ARQUIVO.jsonl` usa o formato de `programSchema`, que exige escopo, disciplina do edital, caminho, URL e localizador. Só confirme fonte primária, edição/modalidade e retificações após conferir o documento e a pertinência da especialidade e da fase. O campo `amendments` registra URLs e itens das retificações aplicáveis; `amendmentsChecked` indica que foram conferidas, inclusive quando não existem. `completeScopeVerified` é necessário para afirmar ausência, além da confirmação por item.

`--vinculos-edital ARQUIVO.jsonl` usa `bindingSchema`. Cada linha atesta a mesma prova e caminho do programa pelo ID e hash de conteúdo, escopo exato, URL e item do programa e URL/localizador da questão conferida. Uma cópia de terceiro ainda não conferida com a fonte primária, um caderno de outra edição ou um título parecido não são vínculos. Sem vínculo, o item permanece em revisão mesmo que o candidato coincida com o rótulo importado. A edição é o rótulo do registro, com anos de aplicação e ingresso separados quando a fonte os identifica.

- `simulacao.jsonl` registra uma decisão por ID. `candidate` mantém o caminho avaliado e `after` o resultado hipotético em que só propostas sem bloqueios mudam. `manualFields: null` indica histórico desconhecido e `[]` indica ausência atestada. O export atual não atesta essa ausência. As secundárias têm evidência e confiança próprias e ficam fora dos totais.
- `cobertura.json` descreve o inventário importado; `cobertura-documental.json` conta somente os caminhos com vínculo comprovado. Cada relatório agrupa por prova, edição e caminho; conta prefixos sem duplicar IDs em cada célula. A chave de hash é apenas um indício: itens incompletos ou com figura não são deduplicados na cobertura. Ausência exige escopo verificado e sem pendências. Registro sem nível preenchido e prova com pendências aparecem explicitamente.
- `contagem-por-banca.json` separa as contagens importadas das documentadas e mantém banca, instituição e concurso em dimensões distintas.
- `resumo.json` registra reconciliação, decisões e riscos contados. Para repetir o ensaio, use outro diretório de saída e compare todos os arquivos.
- `sugestoes.jsonl` separa cada ID e campo com evidência, confiança, valor original, candidato e valor efetivo. `--linha-de-base` aceita o `simulacao.jsonl` anterior para medir a variação dos candidatos sobre os mesmos IDs e valores de origem.
- `topicos-suficientes.jsonl` registra casos em que o classificador justifica que o tópico existente já descreve a questão no nível sustentado pelo enunciado. A ausência de subtópico, por si só, fica como profundidade indeterminada.
- `hipoteses-estruturais.jsonl` reconstrói caminhos originais do provedor quando há apoio de outros itens. Mantém todos os níveis em uma hipótese para revisão, fora da saída pedagógica e da cobertura efetiva.
- `pendencias-origem.jsonl` traz ID, metadados brutos do recorte e motivo. A auditoria de oficiais reconta a triagem contra título, instituição, banca e ano exatos.
- `--evidencia-documental` registra a versão de documentos auxiliares pelo SHA-256. `--confronto-cadernos` aceita evidências locais no formato `{id, ano, docs}` e confere IDs e ano cadastrado. Evidência de um título ou caderno não vincula automaticamente uma edição a outras questões.

`rehearsal.ts` executa apenas no esquema dedicado `military_rehearsal`, montado pela suíte com dados sintéticos. O roteiro trava vínculos, limita o universo a itens militares ativos, verifica estado e versão, registra antes/depois no diário na mesma transação e recusa reversão após alteração concorrente. A reversão restaura a taxonomia e o hash anteriores com nova versão operacional. O relatório local nunca abre conexão com o banco. A política de propagação para cópias em monitores exige revisão separada.

```sh
node --import tsx --test src/scripts/military-reclassification/core.test.ts
npm install --prefix /tmp/mm-military-rehearsal --no-save @electric-sql/pglite@0.6.3
MILITARY_PGLITE_MODULE=/tmp/mm-military-rehearsal/node_modules/@electric-sql/pglite/dist/index.js \
  node --import tsx --test src/scripts/military-reclassification/rehearsal.integration.test.ts
npm run typecheck
```

## Vínculo prova→edital e conferência de contagens (`edital-link/`)

```bash
node --import tsx src/scripts/military-reclassification/edital-link/run.ts \
  --entrada /caminho/privado/insumos --saida /caminho/novo \
  --edicoes edicoes-edital.csv --estrutura estrutura-provas-edital.csv \
  --programa aeronautica.csv --programa marinha.csv --programa exercito.csv --programa ita.csv \
  --cadernos confronto-eags-local.jsonl --cadernos-edicao aeronautica-confronto-cadernos.csv \
  [--qconcursos evidencia-qc-eear.jsonl]
```

- Prova = `exam_name` + ano + banca + instituição; a escola vem da triagem. Estados: `vinculado` (uma única edição pelo ano do título e pelo ano de aplicação, ou caderno conferido por texto apontando uma só edição), `ambíguo` (leituras do ano ou cadernos apontam edições diferentes) e `sem edital do ano`.
- `edicoes-edital.csv` é o catálogo curado das edições, com ano do título, ano de aplicação e a evidência de cada ano.
- A conferência compara as questões objetivas previstas na estrutura do edital com o banco: `bate`, `faltam N`, `sobram N`, `matéria fora do edital`, `sem edital`, `estrutura pendente` e, na EEAR (CFS/EAGS), `edital não define quantidade`.
- A normalização de matérias (`subjects.ts`) é determinística e testada; a soma das três saídas reconcilia com o total do banco ou o script falha.
- `run-caderno-match.ts` confronta cada enunciado com os cadernos oficiais (sequências de 8 palavras NFKD, ≥60%, mínimo 3) e lê a edição do cabeçalho do caderno ou, sem ela, da pasta da lista oficial no nome do arquivo. Vínculo por caderno exige ≥3 itens, ≥90% numa edição e ≥50% da prova casada; o critério do `ambíguo` diz o motivo (`mistura de edições`, `cobertura baixa`, `poucos itens casados`).
- Vínculo por item: prova sem edição dominante nos cadernos é dividida pelo caderno de cada questão. `vinculo-prova-edital.csv` tem uma linha por prova×edição, com `origem_vinculo` (`prova inteira` ou `por item`); os estados por item são `vinculado`, `ambíguo por item` (várias edições ou edição fora do catálogo) e `pendente: sem caderno`. `vinculo-questao-edital.csv` traz id → edição com o mesmo critério (entrada da reclassificação de tópicos). As somas são verificadas por assert.
- Unidades vinculadas (mesma edição e área: especialidade no EAGS/CFGS; BCT ou demais no CFS) conferem questões distintas (`n_banco_distintas`).
- `--qconcursos` (v7): evidência secundária do QConcursos (terceiro, confiança média), uma linha por casamento QC→banco sem enunciado (`{id, q, score, provas:[{ano, prova}]}`). O nome da prova no QC dá família (especialidade do EAGS → EAGS; tráfego aéreo, aeronavegantes, guarda e segurança → CFS; sem área → ignorada) e turma (`Turma N` = CFS N/AAAA). O ano do QC é comparado com o ano de aplicação e com o do título do catálogo; vale a leitura de maior concordância com os cadernos oficiais, e o QC só é usado se concordar em ≥95% de ≥100 questões com caderno. Edição sem ano de aplicação no catálogo não é inferida. O QC só vincula questões não vinculadas, com edição única do catálogo da família da prova e compatível com o caderno da questão; caderno ou ano nunca são trocados, e as divergências vão para `conflitos-qconcursos.csv`. As saídas ganham `base_vinculo` (`caderno oficial`, `ano do edital`, `QConcursos (terceiro)`) e `confianca` (alta/média). Disciplinas e assuntos do QC não são usados.
- Prova de sargento cadastrada sob EPCAR/AFA segue a regra de família da EEAR (o título prevalece sobre a escola), mas desde a v8 só vincula a edição da **mesma escola** da triagem: se a edição existe só em outra escola, a prova fica `ambíguo` e o critério começa com "escola divergente" (`base_vinculo` fica vazio, como em todo não vinculado); se nem lá haveria edição, segue `sem edital do ano`. O build falha se uma questão vinculada tiver edição de outra escola.
- Na parte comum do EAGS, somada entre especialidades, o estado usa `n_banco_distintas`: a mesma questão cadastrada em várias especialidades conta uma vez (enunciado parecido **e** alternativas coincidentes, para não fundir questões diferentes do mesmo texto-base).

### v8 (E1)

- Rodar com `--qconcursos evidencia-qc-eear.jsonl` **e** `--qconcursos-todas qc_evidencia_todas.csv` (sem o primeiro, o EEAR vinculado cai de 3.620 para 3.581).
- `--qconcursos-todas qc_evidencia_todas.csv`: evidência QC de todas as escolas (sem enunciado), mesmas regras da v7 (só pendentes, caderno prevalece, nunca cria edição). Divergências de ano banco × QC vão para `divergencias-ano-qc.csv`, sem correção.
- `vinculo-questao-edital.csv` ganha `escola_edicao`, `materia_banco`, `materia_edital`, `regra_materia` e `estado_contagem`.

### Base consolidada (`edital-link/base-reclassificada.ts`)

```bash
node --import tsx src/scripts/military-reclassification/edital-link/base-reclassificada.ts \
  --entrada /caminho/privado/insumos --vinculo vinculo-edital-v8 --proposta reclassificacao-proposta.csv \
  --qc-confirmadas qc_confirmadas.csv --edicoes edicoes-edital-v8.csv --programa aeronautica.csv [...] --saida /caminho/novo
```

- Uma linha por questão (10.277), arquivos 0600, sem enunciado. Matéria proposta = matéria do edital pela normalização; no EAGS, matéria específica do banco vira `Específica: <especialidade>`.
- Tópico: `sem edital do ano` → `sem_edital`; vínculo ambíguo/pendente → `revisao_humana`; questão em `qc_confirmadas` → assunto do QC mapeado à linha do edital (mesma regra do híbrido: stems do assunto mais específico ⊆ linha da disciplina, no máximo 3 empates); uma linha só → `aceito`, senão `revisao_humana`, e diverge do aceito do híbrido → `revisao_humana` (`fonte_topico=qconcursos_confirmado`); demais vinculadas usam a proposta do Pleno (`fora_do_programa` → `revisao_humana`); id sem proposta → `nao_processado`.
- Asserts: total = banco, ids únicos, `qconcursos_confirmado` só para ids confirmados, `aceito` sempre com linha. Rodar de novo a cada atualização de `reclassificacao-proposta.csv`.
- `contas-por-prova.md/.csv`: escola → ano → prova → matéria com previsto, banco, distintas, diferença e causa provável (prova parcial quando <50% da prova está no banco; duplicadas; ausentes/anuladas não se distinguem sem gabarito).

### E4 na base: questões novas, critério de "auditado" e revisão em lote

```bash
node --import tsx src/scripts/military-reclassification/edital-link/base-reclassificada.ts \
  ... --proposta reclassificacao-proposta.csv [--proposta atualizacao-hibrido.csv] \
  --staging provas-antigas/extraidas/questoes-staging.jsonl --qc-dir qconcursos [--exigir-auditado] --saida /caminho/novo
node --import tsx src/scripts/military-reclassification/edital-link/revisao-grupos.ts \
  --base base-reclassificada-proposta.csv --fila reclassificacao-fila-revisao.csv --programa aeronautica.csv [...] --saida /caminho/novo
```

- `--staging` (`edital-link/staging.ts`): só as questões novas do E4 (`nova`/`nova_com_qc`, versão canônica do caderno) entram, com `origem=staging_e4` e id = `id_staging`. Edição = nome igual ao do caderno no catálogo v8, senão a única edição da escola (e família, na EEAR) com o mesmo ano de aplicação; sem edição → `sem_edital`. Matéria = do edital (`mapToEdital`; EAGS: matéria da especialidade → `Específica: <especialidade>`). Tópico sugerido = assunto do QC (só `nova_com_qc`) numa única linha do programa. Figura → `imagem`; OCR, fórmula linearizada, alternativas incompletas, gabarito pendente/sem rótulo → `revisao_humana` com o motivo; `aceito` só com extração limpa, QC casado em ≥80% do texto e uma linha do edital. O staging é lido só para metadados (nenhum enunciado na saída).
- `--proposta` aceita vários arquivos (o último vence por id): proposta cumulativa + CSV de atualização do híbrido.
- Saída ganha `origem` e `motivo_pendencia` (vazio só no `aceito`). **Auditado** = toda questão (banco + E4) numa decisão final (`aceito`, `revisao_humana`, `imagem`, `idioma_misto`, `sem_edital`), zero `nao_processado` e motivo legível em toda pendência: `assertAuditado` (teste em `staging.test.ts`); `--exigir-auditado` faz a CLI falhar se não for.
- `revisao-grupos.ts`: fila = `revisao_humana` + `imagem` + `idioma_misto`. Grupo = escola + matéria do edital + tópico do banco (nas novas, o assunto do QC sugerido). Por grupo: tipo de pendência principal, linha sugerida (1ª candidata do híbrido; nas novas, a do QC) e parcela, decisão sugerida e quantas questões ela resolve (linha com ≥70% do grupo, ou pendência do mesmo tipo para o grupo inteiro). `planilha-revisao-grupos.csv` (coluna `aprovar (sim/nao)` para o usuário), `revisao-grupos-ids.csv` (id → grupo) e o resumo com quantos grupos cobrem 80% da fila, também na leitura mais grossa (escola + matéria + tipo de pendência). Asserts: grupos somam a fila e nenhuma questão em dois grupos.
