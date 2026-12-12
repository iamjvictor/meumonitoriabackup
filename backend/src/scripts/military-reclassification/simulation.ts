import { isDeepStrictEqual } from 'node:util';
import {
  assessmentSchema, levels, type Blocker, type ClassificationPath,
  type MilitaryItem, type OriginFinding, type PedagogicalAssessment,
} from './contracts.js';

export type SimulationRecord = {
  id: string;
  before: ClassificationPath;
  after: ClassificationPath;
  candidate: ClassificationPath;
  decision: 'manter' | 'propor' | 'revisar';
  origin: OriginFinding | null;
  confidence: Record<'origin' | typeof levels[number], 'high' | 'medium' | 'low' | null>;
  rule: string[];
  evidence: string[];
  blockers: Blocker[];
  secondary: NonNullable<PedagogicalAssessment['secondary']>;
  findings: PedagogicalAssessment['candidates'];
  sufficientTopic?: PedagogicalAssessment['sufficientTopic'];
  duplicateKey: string | null;
};

export function simulate(
  item: MilitaryItem,
  origin: OriginFinding | null,
  originBlockers: Blocker[],
  assessment: PedagogicalAssessment,
  duplicateKey: string | null,
  extraBlockers: Blocker[] = [],
): SimulationRecord {
  const { candidates, sufficientTopic, secondary = [], blockers: classBlockers = [] } = assessmentSchema.parse(assessment);
  const before = item.current;
  const candidate = { ...before };
  const blockers = new Set<Blocker>([...originBlockers, ...classBlockers, ...extraBlockers]);
  if (item.incomplete) blockers.add('INCOMPLETE_TEXT');
  if (item.figureDependent) blockers.add('FIGURE_DEPENDENT');
  if (!origin || origin.confidence === 'low') blockers.add('UNRESOLVED_ORIGIN');
  let ancestorChanged = false;

  for (const level of levels) {
    const finding = candidates[level];
    if (finding) {
      candidate[level] = finding.value;
      if (finding.value !== before[level]) {
        ancestorChanged = true;
        if (finding.confidence !== 'high') blockers.add('INSUFFICIENT_EVIDENCE');
      }
    } else if (ancestorChanged && before[level] !== null) {
      blockers.add('INCOMPATIBLE_HIERARCHY');
    }
  }
  if ((!candidate.subject && (candidate.topic || candidate.subtopic)) || (!candidate.topic && candidate.subtopic)) {
    blockers.add('INCOMPATIBLE_HIERARCHY');
  }
  const changed = levels.filter((level) => candidate[level] !== before[level]);
  if (changed.some((level) => item.manualFields?.includes(level))) blockers.add('MANUAL_EDIT');
  if (changed.length) {
    if (item.manualFields === null) blockers.add('UNKNOWN_MANUAL_HISTORY');
    if (item.linkedCopies == null) blockers.add('UNKNOWN_LINKS');
    else if (item.linkedCopies > 0) blockers.add('LINKED_COPY');
  }
  if (!before.subject && !candidate.subject) blockers.add('NO_CLASSIFICATION');
  const decision = blockers.size ? 'revisar' : changed.length ? 'propor' : 'manter';
  const findings = Object.values(candidates);
  return {
    id: item.id,
    before,
    after: decision === 'propor' ? candidate : before,
    candidate,
    decision,
    origin,
    confidence: {
      origin: origin?.confidence ?? null,
      subject: candidates.subject?.confidence ?? null,
      topic: candidates.topic?.confidence ?? null,
      subtopic: candidates.subtopic?.confidence ?? null,
    },
    rule: [...new Set([...(origin ? [origin.rule] : []), ...findings.map((finding) => finding.rule)])],
    evidence: [...new Set([...(origin?.evidence ?? []), ...findings.flatMap((finding) => finding.evidence)])],
    blockers: [...blockers].sort(),
    secondary: secondary.filter(({ value }) => !isDeepStrictEqual(value, candidate)),
    findings: candidates,
    ...(sufficientTopic && sufficientTopic.value === before.topic && !before.subtopic
      && sufficientTopic.confidence !== 'low' && !candidates.subtopic
      && !item.figureDependent && !item.incomplete && !classBlockers.includes('CONFLICTING_EVIDENCE')
      && (!candidates.topic || candidates.topic.value === before.topic) ? { sufficientTopic } : {}),
    duplicateKey,
  };
}
