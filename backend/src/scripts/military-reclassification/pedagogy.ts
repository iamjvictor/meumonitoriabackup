import type { Blocker, MilitaryItem, PedagogicalAssessment } from './contracts.js';

// These paths occur in the local inventory. A matched expression is evidence of
// the task being asked, not proof that a passing mention defines the question.
const rules = [
  { subject: 'Física', topic: 'Mecânica', subtopic: 'Cinemática', id: 'fisica-cinematica-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:velocidade media|aceleracao media)\b/ },
  { subject: 'Matemática', topic: 'Probabilidade', id: 'matematica-probabilidade-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bprobabilidade\s+de\b/ },
  { subject: 'Língua Portuguesa', topic: 'Figuras de linguagem', id: 'portugues-figuras-tarefa', pattern: /\b(?:identifique|assinale|indique)\b[^.!?]{0,100}\bfigura de linguagem\b/ },
  { subject: 'Língua Portuguesa', topic: 'Emprego do sinal indicativo de crase', id: 'portugues-crase-tarefa', pattern: /\b(?:identifique|assinale|indique)\b[^.!?]{0,100}\b(?:emprego|uso) (?:do sinal indicativo )?de crase\b/ },
  { subject: 'Matemática', topic: 'Progressão Aritmética - PA', id: 'matematica-pa-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:termo|razao) (?:de|da) (?:uma )?progressao aritmetica\b/ },
  { subject: 'Matemática', topic: 'Porcentagem', id: 'matematica-percentagem-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\b(?:percentual|porcentagem) de\b/ },
  { subject: 'Química', topic: 'Química Cinética', id: 'quimica-cinetica-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bvelocidade (?:media )?(?:da|de uma) reacao quimica\b/ },
  { subject: 'Biologia', topic: 'Genética', id: 'biologia-genetica-tarefa', pattern: /\b(?:determine|identifique|indique)\b[^.!?]{0,100}\bgenotipo (?:dos?|das?) (?:individuos?|descendentes?)\b/ },
  { subject: 'Geografia', topic: 'Cartografia', id: 'geografia-cartografia-tarefa', pattern: /\b(?:calcule|determine|encontre)\b[^.!?]{0,100}\bescala (?:cartografica|do mapa)\b/ },
] as const;

function normalized(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Conservative preview only; never assigns origin or mutates the item. */
export function classifyPedagogy(item: MilitaryItem): PedagogicalAssessment {
  const blockers: Blocker[] = [];
  if (item.incomplete) blockers.push('INCOMPLETE_TEXT');
  if (item.figureDependent) blockers.push('FIGURE_DEPENDENT');
  if (item.manualFields?.length) blockers.push('MANUAL_EDIT');
  if (blockers.length || !item.statement.trim()) {
    return { candidates: {}, ...(blockers.length ? { blockers } : {}) };
  }

  const statement = normalized(item.statement);
  const matched = rules.filter((rule) => rule.subject === item.current.subject && rule.pattern.test(statement));
  if (matched.length > 1) return { candidates: {}, blockers: ['CONFLICTING_EVIDENCE'] };
  const rule = matched[0];
  if (!rule || (item.current.topic && item.current.topic !== rule.topic)) return { candidates: {} };
  if ('subtopic' in rule && item.current.subtopic && item.current.subtopic !== rule.subtopic) return { candidates: {} };

  const candidates: PedagogicalAssessment['candidates'] = {};
  const evidence = [statement.match(rule.pattern)![0]];
  if (!item.current.topic) candidates.topic = { value: rule.topic, confidence: 'medium', rule: rule.id, evidence };
  if ('subtopic' in rule && !item.current.subtopic) {
    candidates.subtopic = { value: rule.subtopic, confidence: 'medium', rule: rule.id, evidence };
  }
  return { candidates };
}
