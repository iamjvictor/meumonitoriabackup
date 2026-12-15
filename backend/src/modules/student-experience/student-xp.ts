/**
 * Fonte ÚNICA de XP do aluno (ranking e card de experiência). Regras:
 * - desafio diário: 100 XP por acerto + 20 XP por dia consecutivo de acerto (a partir do 2º dia, fuso America/Sao_Paulo); fonte = DailyChallengeAttempt;
 * - prática: +5 por questão respondida e +10 por acerto; simulado: idem; fonte = StudentQuestionAttempt dos modos PRACTICE e SIMULATED
 *   (o espelho DAILY_CHALLENGE em StudentQuestionAttempt NÃO conta, para não contar o desafio duas vezes);
 * - flashcard: +5 por revisão; fonte = StudentFlashcardReviewLog;
 * - período: semana = últimos 7 dias corridos; mês = YYYY-MM em America/Sao_Paulo (padrão: mês atual); tudo = sem janela.
 * Ranking (por monitor) e card (por monitor quando monitorId é informado) usam a MESMA função e a MESMA janela.
 */
export const TIME_ZONE = 'America/Sao_Paulo';
export const XP_PER_LEVEL = 500;
export const XP = { dailyChallengeCorrect: 100, streakBonusPerDay: 20, answered: 5, correctBonus: 10, flashcardReviewed: 5 } as const;
export type XpPeriod = 'week' | 'month' | 'all';

export function dateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
export function currentMonthKey(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' }).format(now);
}

export function calculateStreakStats(dateKeys: Set<string>): { currentStreak: number; longestStreak: number; bonusDays: number; bonusXp: number } {
  if (dateKeys.size === 0) return { currentStreak: 0, longestStreak: 0, bonusDays: 0, bonusXp: 0 };
  let longest = 0; let current = 0; let totalBonusDays = 0; let previous: Date | null = null;
  for (const value of [...dateKeys].sort()) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (previous !== null && date.getTime() - previous.getTime() === 86_400_000) { current += 1; totalBonusDays += 1; } else { current = 1; }
    longest = Math.max(longest, current); previous = date;
  }
  return { currentStreak: current, longestStreak: longest, bonusDays: totalBonusDays, bonusXp: totalBonusDays * XP.streakBonusPerDay };
}

/** Janela do período; `null` quando o mês é inválido (o controller responde 422). Mês: [dia 1 00:00 BRT, dia 1 do mês seguinte 00:00 BRT). */
export function resolveXpWindow(period: XpPeriod | undefined, month: string | undefined, now = new Date()): { start?: Date; end?: Date } | null {
  if (period === 'all') return {};
  if (period === 'week') return { start: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) };
  const value = month ?? currentMonthKey(now);
  if (!/^\d{4}-\d{2}$/.test(value)) return null;
  const [year, numericMonth] = value.split('-').map(Number);
  if (!year || !numericMonth || numericMonth < 1 || numericMonth > 12) return null;
  return { start: new Date(Date.UTC(year, numericMonth - 1, 1, 3, 0, 0, 0)), end: new Date(Date.UTC(year, numericMonth, 1, 3, 0, 0, 0)) };
}

/** Quantidade de desafios do período, derivada da MESMA janela (semana = 7 dias; mês = dias do mês); 'all' não tem janela: o chamador conta no banco. Antes semana era 7 fixo e mês contava linhas do banco (7 × 0 num monitor sem atividade). */
export function xpWindowChallengeDays(period: XpPeriod | undefined, window: { start?: Date; end?: Date }): number | null {
  if (period === 'all') return null;
  if (period === 'week') return 7;
  if (!window.start || !window.end) return null;
  return Math.round((window.end.getTime() - window.start.getTime()) / (24 * 60 * 60 * 1000));
}

export type XpActivity = {
  dailyChallengesAnswered: number; dailyChallengesCorrect: number; dailyChallengeCorrectDates: Set<string>;
  practiceAnswered: number; practiceCorrect: number; simulatedAnswered: number; simulatedCorrect: number; flashcardsReviewed: number;
  /** dias com qualquer atividade (não entra no XP). */
  activeDates: Set<string>;
};
export const newXpActivity = (): XpActivity => ({ dailyChallengesAnswered: 0, dailyChallengesCorrect: 0, dailyChallengeCorrectDates: new Set(), practiceAnswered: 0, practiceCorrect: 0, simulatedAnswered: 0, simulatedCorrect: 0, flashcardsReviewed: 0, activeDates: new Set() });

export function addDailyChallengeAttempt(activity: XpActivity, attempt: { isCorrect: boolean; answeredAt: Date }) {
  activity.dailyChallengesAnswered += 1;
  if (attempt.isCorrect) { const key = dateKey(attempt.answeredAt); activity.dailyChallengesCorrect += 1; activity.dailyChallengeCorrectDates.add(key); activity.activeDates.add(key); }
}
/** Só PRACTICE e SIMULATED; o modo DAILY_CHALLENGE é o espelho do desafio e entra apenas por addDailyChallengeAttempt. */
export function addQuestionAttempt(activity: XpActivity, attempt: { mode: string; isCorrect: boolean; answeredAt: Date }) {
  if (attempt.mode === 'SIMULATED') { activity.simulatedAnswered += 1; if (attempt.isCorrect) activity.simulatedCorrect += 1; }
  else if (attempt.mode === 'PRACTICE') { activity.practiceAnswered += 1; if (attempt.isCorrect) activity.practiceCorrect += 1; }
  else return;
  activity.activeDates.add(dateKey(attempt.answeredAt));
}
export function addFlashcardReview(activity: XpActivity, log: { reviewedAt: Date }) { activity.flashcardsReviewed += 1; activity.activeDates.add(dateKey(log.reviewedAt)); }

export function computeXp(activity: XpActivity) {
  const streak = calculateStreakStats(activity.dailyChallengeCorrectDates);
  const dailyChallengeXp = activity.dailyChallengesCorrect * XP.dailyChallengeCorrect + streak.bonusXp;
  const practiceXp = activity.practiceAnswered * XP.answered + activity.practiceCorrect * XP.correctBonus;
  const simulatedXp = activity.simulatedAnswered * XP.answered + activity.simulatedCorrect * XP.correctBonus;
  const flashcardXp = activity.flashcardsReviewed * XP.flashcardReviewed;
  return { totalXp: dailyChallengeXp + practiceXp + simulatedXp + flashcardXp, dailyChallengeXp, streakBonusXp: streak.bonusXp, practiceXp, simulatedXp, flashcardXp, streakDays: streak.longestStreak };
}
