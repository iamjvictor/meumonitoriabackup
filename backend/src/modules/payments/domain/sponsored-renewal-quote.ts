import { calculateServicePeriod } from './sponsored-service-period.js';

export type RenewalProductKind = 'MONITOR' | 'COURSE';

/** Um grupo da seleção: alunos de uma turma de um produto, com o valor por vaga desse produto. */
export type RenewalQuoteGroup = {
  kind: RenewalProductKind;
  productId: string;
  productName: string;
  classId: string | null;
  unitAmountCents: number;
  /** Vencimento atual de cada aluno neste produto (null quando não há acesso vigente). */
  students: Array<{ email: string; currentEndsAt: Date | null }>;
};

export type RenewalQuoteLine = {
  email: string;
  kind: RenewalProductKind;
  productId: string;
  productName: string;
  classId: string | null;
  currentEndsAt: string | null;
  newEndsAt: string;
  amountCents: number;
};

export type RenewalQuote = {
  serviceMonths: number;
  lines: RenewalQuoteLine[];
  groups: Array<{ kind: RenewalProductKind; productId: string; productName: string; classId: string | null; seatCount: number; unitAmountCents: number; subtotalCents: number }>;
  totalAmountCents: number;
};

/**
 * Cotação da renovação mista: cada aluno paga o valor do produto que tem e o novo
 * período começa no vencimento dele (ou agora, se o acesso já venceu), com o mesmo
 * número de meses para todos.
 */
export function buildRenewalQuote(groups: RenewalQuoteGroup[], serviceMonths: number, now: Date): RenewalQuote {
  const lines: RenewalQuoteLine[] = [];
  const summary: RenewalQuote['groups'] = [];
  for (const group of groups) {
    if (!Number.isInteger(group.unitAmountCents) || group.unitAmountCents <= 0) throw new Error('INVALID_UNIT_AMOUNT');
    for (const student of group.students) {
      const period = calculateServicePeriod(now, student.currentEndsAt, serviceMonths);
      lines.push({
        email: student.email,
        kind: group.kind,
        productId: group.productId,
        productName: group.productName,
        classId: group.classId,
        currentEndsAt: student.currentEndsAt && student.currentEndsAt > now ? student.currentEndsAt.toISOString() : null,
        newEndsAt: period.endsAt.toISOString(),
        amountCents: group.unitAmountCents,
      });
    }
    summary.push({
      kind: group.kind, productId: group.productId, productName: group.productName, classId: group.classId,
      seatCount: group.students.length, unitAmountCents: group.unitAmountCents, subtotalCents: group.unitAmountCents * group.students.length,
    });
  }
  return { serviceMonths, lines, groups: summary, totalAmountCents: summary.reduce((total, group) => total + group.subtotalCents, 0) };
}
