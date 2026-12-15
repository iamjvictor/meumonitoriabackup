import { StudentExperienceRepository, type ExperienceFilter } from '../repositories/student-experience.repository.js';
import { XP_PER_LEVEL, addDailyChallengeAttempt, addFlashcardReview, addQuestionAttempt, calculateStreakStats, computeXp, newXpActivity, resolveXpWindow } from '../student-xp.js';

export type ExperienceCounts = {
  dailyChallengesAnswered: number;
  dailyChallengesCorrect: number;
  streakDays: number;
  practiceAnswered: number;
  practiceCorrect: number;
  simulatedAnswered: number;
  simulatedCorrect: number;
  flashcardsReviewed: number;
  flashcardsRetained: number;
};

export type ExperienceBreakdown = {
  dailyChallengeXp: number;
  streakBonusXp: number;
  practiceXp: number;
  simulatedXp: number;
  flashcardXp: number;
};

export type ExperienceResult = {
  totalXp: number;
  level: number;
  currentLevelProgress: number;
  nextLevelXp: number;
  totalQuestionsAnswered: number;
  totalQuestionsCorrect: number;
  overallAccuracy: number;
  counts: ExperienceCounts;
  breakdown: ExperienceBreakdown;
};

export { calculateStreakStats };

export function calculateConsecutiveStreak(dateKeys: Set<string>): number {
  return calculateStreakStats(dateKeys).longestStreak;
}

/**
 * XP e contagens do aluno a partir dos registros do período. `dailyAttempts` (DailyChallengeAttempt) é a fonte do desafio diário, a mesma do ranking;
 * sem ele (testes antigos/chamadas legadas) o desafio sai das tentativas de questão em modo DAILY_CHALLENGE.
 */
export function computeExperienceFromData(
  questionAttempts: Array<{ mode: string; isCorrect: boolean; answeredAt: Date }>,
  flashcardLogs: Array<{ rating: string; reviewedAt: Date }>,
  dailyAttempts?: Array<{ isCorrect: boolean; answeredAt: Date }>
): ExperienceResult {
  const activity = newXpActivity();
  for (const attempt of dailyAttempts ?? questionAttempts.filter((item) => item.mode === 'DAILY_CHALLENGE')) addDailyChallengeAttempt(activity, attempt);
  for (const attempt of questionAttempts) addQuestionAttempt(activity, attempt);
  let flashcardsRetained = 0;
  for (const log of flashcardLogs) {
    addFlashcardReview(activity, log);
    if (log.rating === 'GOOD' || log.rating === 'EASY') flashcardsRetained += 1;
  }
  const xp = computeXp(activity);
  const totalQuestionsAnswered = activity.dailyChallengesAnswered + activity.practiceAnswered + activity.simulatedAnswered;
  const totalQuestionsCorrect = activity.dailyChallengesCorrect + activity.practiceCorrect + activity.simulatedCorrect;
  const overallAccuracy = totalQuestionsAnswered > 0 ? Math.round((totalQuestionsCorrect / totalQuestionsAnswered) * 100) : 0;
  return {
    totalXp: xp.totalXp,
    level: Math.floor(xp.totalXp / XP_PER_LEVEL) + 1,
    currentLevelProgress: xp.totalXp % XP_PER_LEVEL,
    nextLevelXp: XP_PER_LEVEL,
    totalQuestionsAnswered,
    totalQuestionsCorrect,
    overallAccuracy,
    counts: {
      dailyChallengesAnswered: activity.dailyChallengesAnswered, dailyChallengesCorrect: activity.dailyChallengesCorrect, streakDays: xp.streakDays,
      practiceAnswered: activity.practiceAnswered, practiceCorrect: activity.practiceCorrect, simulatedAnswered: activity.simulatedAnswered, simulatedCorrect: activity.simulatedCorrect,
      flashcardsReviewed: activity.flashcardsReviewed, flashcardsRetained,
    },
    breakdown: { dailyChallengeXp: xp.dailyChallengeXp, streakBonusXp: xp.streakBonusXp, practiceXp: xp.practiceXp, simulatedXp: xp.simulatedXp, flashcardXp: xp.flashcardXp },
  };
}

export class StudentExperienceService {
  constructor(private readonly repository = new StudentExperienceRepository()) {}

  async getExperience(userId: string, filterInput: { monitorId?: string; period?: 'week' | 'month' | 'all'; month?: string } = {}): Promise<ExperienceResult> {
    const student = await this.repository.findStudentByUserId(userId);
    if (!student) throw new Error('STUDENT_NOT_FOUND');

    const window = resolveXpWindow(filterInput.period, filterInput.month);
    if (!window) throw new Error('INVALID_MONTH');
    const { start: startDate, end: endDate } = window;

    const filter: ExperienceFilter = {
      studentId: student.id,
      monitorId: filterInput.monitorId,
      startDate,
      endDate,
    };

    const [questionAttempts, flashcardLogs, dailyAttempts] = await Promise.all([
      this.repository.getQuestionAttempts(filter),
      this.repository.getFlashcardReviewLogs(filter),
      this.repository.getDailyChallengeAttempts(filter),
    ]);

    return computeExperienceFromData(questionAttempts, flashcardLogs, dailyAttempts);
  }
}
