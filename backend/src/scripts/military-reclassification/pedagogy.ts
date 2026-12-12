import type { Blocker, MilitaryItem, PedagogicalAssessment } from './contracts.js';

// These paths occur in the local inventory. A matched expression is evidence of
// the task being asked, not proof that a passing mention defines the question.
const rules = [
  { subject: 'Física', topic: 'Mecânica', subtopic: 'Cinemática', id: 'fisica-cinematica-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:velocidade media|aceleracao media)\b/ },
  { subject: 'Matemática', topic: 'Probabilidade', id: 'matematica-probabilidade-tarefa', pattern: /\b(?:(?:calcule|determine|encontre)\b[^.!?]{0,100}\bprobabilidade\s+de|qual (?:e )?a probabilidade (?:de|do|da))\b/ },
  { subject: 'Língua Portuguesa', topic: 'Figuras de linguagem', id: 'portugues-figuras-tarefa', pattern: /\b(?:identifique|assinale|indique)\b[^.!?]{0,100}\bfigura de linguagem\b/ },
  { subject: 'Língua Portuguesa', topic: 'Emprego do sinal indicativo de crase', id: 'portugues-crase-tarefa', pattern: /\b(?:identifique|assinale|indique)\b[^.!?]{0,100}\b(?:emprego|uso) (?:do sinal indicativo )?de crase\b/ },
  { subject: 'Matemática', topic: 'Progressão Aritmética - PA', id: 'matematica-pa-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:termo|razao) (?:de|da) (?:uma )?progressao aritmetica\b/ },
  { subject: 'Matemática', topic: 'Porcentagem', id: 'matematica-percentagem-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:percentual|porcentagem) de\b/ },
  { subject: 'Química', topic: 'Química Cinética', id: 'quimica-cinetica-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bvelocidade (?:media )?(?:da|de uma) reacao quimica\b/ },
  { subject: 'Biologia', topic: 'Genética', id: 'biologia-genetica-tarefa', pattern: /\b(?:determine|identifique|indique)\b[^.!?]{0,100}\bgenotipo (?:dos?|das?) (?:individuos?|descendentes?)\b/ },
  { subject: 'Geografia', topic: 'Cartografia', id: 'geografia-cartografia-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bescala (?:cartografica|do mapa)\b/ },
  { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: 'Verbos | Verbs', id: 'ingles-to-be-alternativas', pattern: /\bcomplete\b[^.!?]{0,100}\b(?:correct|appropriate) form of (?:the )?verb (?:to )?be\b/ },
  { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: 'Verbos | Verbs', id: 'ingles-tempo-verbal-tarefa', pattern: /\b(?:(?:choose|select|identify)\s+(?:the\s+)?(?:correct|appropriate|suitable)\s+(?:verb tense|tense of the verb|verbal tense)|complete\b[^.!?]{0,100}\b(?:correct|appropriate|suitable)\s+(?:verb tense|tense of the verb|verbal tense))\b/ },
  { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: 'Pronomes | Pronouns', id: 'ingles-pronome-tarefa', pattern: /\b(?:choose|select|identify)\s+(?:the\s+)?(?:correct|appropriate|suitable)\s+pronoun\b/ },
  { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: 'Pressupostos e subentendidos', id: 'portugues-inferencia-tarefa', pattern: /\b(?:(?:identifique|assinale|indique)\s+(?:(?:o|a|os|as|um|uma)\s+)?(?:pressupost[oa]s?|pressuposic(?:ao|oes)|subentendid[oa]s?)|(?:pressupost[oa]s?|pressuposic(?:ao|oes)|subentendid[oa]s?)\b[^.!?]{0,100}\b(?:depreende[- ]se|infere[- ]se|subentende[- ]se)|(?:infere[- ]se|pode[- ]se inferir|depreende[- ]se)\b[^.!?]{0,120}\b(?:pressupost[oa]s?|pressuposic(?:ao|oes)|subentendid[oa]s?))\b/ },
  { subject: 'Língua Portuguesa', topic: 'Acentuação gráfica', subtopic: 'Regras de acentuação', id: 'portugues-regra-acentuacao', pattern: /\b(?:assinale|identifique|indique)\b[^.!?]{0,100}\bregra de acentuacao\b/ },
  { subject: 'Matemática', topic: 'Geometria Espacial', subtopic: 'Volumes', id: 'matematica-volume-solido', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bvolume (?:do|da|de um|de uma) (?:cilindro|cone|esfera|cubo|prisma|piramide)\b/ },
] as const;

function normalized(value: string): string {
  return value.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').toLowerCase();
}

/** Conservative preview only; never assigns origin or mutates the item. */
export function classifyPedagogy(item: MilitaryItem): PedagogicalAssessment {
  const blockers: Blocker[] = [];
  if (item.incomplete) blockers.push('INCOMPLETE_TEXT');
  if (item.figureDependent) blockers.push('FIGURE_DEPENDENT');
  if (item.manualFields?.length) blockers.push('MANUAL_EDIT');
  if (!item.statement.trim()) {
    return { candidates: {}, ...(blockers.length ? { blockers } : {}) };
  }

  const text = normalized(item.statement).slice(-1200);
  const clauses = text.split(/(?:[.!?]\s+|(?:^|\s)(?:[ivx]{1,5}|\d+)\s*[.)]\s*)/).map((part) => part.trim()).filter(Boolean);
  let statement = clauses.at(-1) ?? '';
  const previous = clauses.at(-2) ?? '';
  const genericChoice = /^(?:(?:assinale|marque|selecione) (?:a )?(?:opcao|alternativa) correta|dados\s*:)/;
  if (genericChoice.test(statement) && /^(?:calcule|determine|encontre)\b/.test(previous)) statement = previous;
  if (item.current.subject === 'Língua Portuguesa' && /^justifique\b/.test(statement)
    && /^(?:identifique|assinale|indique)\s+(?:(?:o|a|os|as|um|uma)\s+)?(?:pressupost|pressuposic|subentendid)/.test(previous)) {
    statement = previous;
  }
  const explicitPresupposition = /\b(?:pressupost[oa]s?|pressuposic(?:ao|oes)|pressupoe[m]?|subentendid[oa]s?)\b/;
  const interpretiveTask = /\b(?:infere[- ]se|pode[- ]se inferir|depreende[- ]se|subentende[- ]se)\b/;
  const broadReading = /\b(?:autor|narrador|eu lirico|tema central|ideia central)\b/;
  if (!blockers.length && item.current.subject === 'Língua Portuguesa'
    && item.current.topic === 'Interpretação de Texto' && !item.current.subtopic
    && interpretiveTask.test(statement) && broadReading.test(statement) && !explicitPresupposition.test(statement)) {
    return {
      candidates: {},
      sufficientTopic: {
        value: item.current.topic, confidence: 'medium', rule: 'portugues-leitura-da-perspectiva',
        evidence: [statement],
      },
    };
  }
  const options = item.alternatives.map((option) => normalized(option).trim().replace(/^[a-e][).]\s*/, '').replace(/[.!?]$/, ''));
  const beForms = new Set(['am', 'is', 'are', 'was', 'were', 'be', 'been', 'being']);
  const hasDistinctBeForms = new Set(options).size >= 2 && options.every((option) => beForms.has(option));
  const tenseInSource = /\b(?:verb tense|tense of the verb|verbal tense)\s+(?:used|found|mentioned)\s+(?:by|in)\b/;
  const scientificPremise = /\bpressupost[oa]s?\s+cientific[oa]s?\b/;
  const matched = rules.filter((rule) => rule.subject === item.current.subject && rule.pattern.test(statement)
    && (rule.id !== 'ingles-to-be-alternativas' || hasDistinctBeForms)
    && (rule.id !== 'ingles-tempo-verbal-tarefa' || !tenseInSource.test(statement))
    && (rule.id !== 'portugues-inferencia-tarefa' || !scientificPremise.test(statement)));
  if (matched.length > 1) return { candidates: {}, blockers: ['CONFLICTING_EVIDENCE'] };
  const rule = matched[0];
  if (rule?.id === 'matematica-percentagem-tarefa' && /\bjuros?\b/.test(text)) return { candidates: {}, ...(blockers.length ? { blockers } : {}) };
  if (!rule || (item.current.topic && item.current.topic !== rule.topic)) return { candidates: {}, ...(blockers.length ? { blockers } : {}) };
  if ('subtopic' in rule && item.current.subtopic && item.current.subtopic !== rule.subtopic) return { candidates: {}, ...(blockers.length ? { blockers } : {}) };

  const candidates: PedagogicalAssessment['candidates'] = {};
  const alternatives = item.alternatives.filter((alternative) => alternative.trim());
  if (rule.subject === 'Língua Inglesa' && alternatives.length < 2) return { candidates: {}, ...(blockers.length ? { blockers } : {}) };
  const evidence = [statement.match(rule.pattern)![0], ...(rule.id === 'ingles-to-be-alternativas' ? ['Alternativas distintas contêm apenas formas do verbo to be'] : []), ...(alternatives.length >= 2 ? [`${alternatives.length} alternativas não vazias`] : [])];
  if (!item.current.topic) candidates.topic = { value: rule.topic, confidence: 'medium', rule: rule.id, evidence };
  if ('subtopic' in rule && !item.current.subtopic) {
    candidates.subtopic = { value: rule.subtopic, confidence: 'medium', rule: rule.id, evidence };
  }
  return { candidates, ...(blockers.length ? { blockers } : {}) };
}
