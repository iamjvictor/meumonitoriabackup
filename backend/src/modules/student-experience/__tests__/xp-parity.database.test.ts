/** XP único: ranking e card de experiência dão o MESMO XP para o mesmo aluno, monitor e período (desafio, prática, simulado e flashcard). Postgres real. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;

test('ranking e experiência: mesmo XP por período (semana, mês, tudo) com desafio, prática, simulado e flashcard', { skip }, async () => {
  process.env.DATABASE_URL = url!;
  const { prisma } = await import('../../../lib/prisma.js');
  const { DailyChallengeRankingRepository } = await import('../../daily_challgens/repositories/daily-challenge-ranking.repository.js');
  const { StudentExperienceService } = await import('../services/student-experience.service.js');
  const { resolveXpWindow } = await import('../student-xp.js');
  const id = () => randomUUID(); const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), m1: id(), m2: id(), subj1: id(), subj2: id(), topic1: id(), topic2: id(), sUser: id(), s: id() };
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  await x(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, 'active', $2::uuid, 'Prof', $3, $3, 'a', $3, now(), now())`, ids.teacher, ids.tUser, `p-${run}`);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno XP', $3, now())`, ids.s, ids.sUser, `a-${run}@exemplo.com`);
  for (const [m, subj, topic] of [[ids.m1, ids.subj1, ids.topic1], [ids.m2, ids.subj2, ids.topic2]] as Array<[string, string, string]>) {
    await x(`INSERT INTO monitors (id, teacher_id, name, status, updated_at) VALUES ($1::uuid, $2::uuid, $3, 'PUBLISHED', now())`, m, ids.teacher, `Monitor ${m.slice(0, 4)}`);
    await x(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'Disciplina', 1, now())`, subj, m);
    await x(`INSERT INTO monitor_topics (id, subject_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'Tópico', 1, now())`, topic, subj);
  }
  const question = async (m: string, subj: string) => { const q = id(); await x(`INSERT INTO questions (id, teacher_id, monitor_id, subject_id, text, alternatives, text_hash, source_key, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Q', '[]'::jsonb, $5, $5, now())`, q, ids.teacher, m, subj, `h-${q}`); return q; };
  const attempt = async (q: string, mode: string, correct: boolean, when: Date) => { const a = id(); await x(`INSERT INTO student_question_attempts (id, student_id, question_id, monitor_id, mode, selected_answer, is_correct, answered_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"StudentQuestionAttemptMode", 'A', $6, $7)`, a, ids.s, q, ids.m1, mode, correct, when); return a; };
  try {
    const q1 = await question(ids.m1, ids.subj1);
    // desafio diário: acerta hoje e ontem (dias consecutivos) e erra há 3 dias; cada desafio tem o espelho DAILY_CHALLENGE em student_question_attempts
    for (const [hours, correct, day] of [[1, true, 0], [25, true, 1], [73, false, 3]] as const) {
      const dc = id(); const when = ago(hours); const qd = await question(ids.m1, ids.subj1); const qa = await attempt(qd, 'DAILY_CHALLENGE', correct, when);
      await x(`INSERT INTO daily_challenges (id, monitor_id, question_id, challenge_date, available_from, available_until, selection_strategy, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, 'TESTE', now())`, dc, ids.m1, qd, ago(hours + 1).toISOString().slice(0, 10), ago(hours + 1), ago(hours - 1));
      await x(`INSERT INTO daily_challenge_attempts (id, daily_challenge_id, student_id, question_attempt_id, is_correct, answered_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6)`, id(), dc, ids.s, qa, correct, when);
      void day;
    }
    // dado legado/órfão: tentativa em modo DAILY_CHALLENGE sem DailyChallengeAttempt. Antes o card contava (+100) e o ranking não; agora nenhum dos dois conta.
    await attempt(await question(ids.m1, ids.subj1), 'DAILY_CHALLENGE', true, ago(2));
    // prática: 3 respondidas, 2 acertos; simulado: 2 respondidas, 1 acerto
    for (const [mode, correct, h] of [['PRACTICE', true, 2], ['PRACTICE', true, 3], ['PRACTICE', false, 4], ['SIMULATED', true, 5], ['SIMULATED', false, 6]] as const) await attempt(q1, mode, correct, ago(h));
    // flashcards: 4 revisões no monitor 1 e 2 no monitor 2 (o card por monitor não pode contar as do outro)
    const flash = async (m: string, subj: string, topic: string) => { const f = id(); await x(`INSERT INTO flashcards (id, teacher_id, monitor_id, subject_id, topic_id, front, back, kind, generation_origin, front_hash, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'F', 'B', 'DEFINITION'::"FlashcardKind", 'TEACHER'::"FlashcardGenerationOrigin", $6, now())`, f, ids.teacher, m, subj, topic, `fh-${f}`); return f; };
    const f1 = await flash(ids.m1, ids.subj1, ids.topic1), f2 = await flash(ids.m2, ids.subj2, ids.topic2);
    for (const [f, n] of [[f1, 4], [f2, 2]] as const) for (let i = 0; i < n; i++) await x(`INSERT INTO student_flashcard_review_logs (id, student_id, flashcard_id, rating, interval_days, ease_factor, reviewed_at, next_review_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'GOOD'::"FlashcardRating", 1, 2.5, $4, now())`, id(), ids.s, f, ago(7 + i));

    // XP esperado (semana e tudo): desafio 2×100 + 1 dia de bônus 20 = 220; prática 3×5 + 2×10 = 35; simulado 2×5 + 1×10 = 20; flashcard 4×5 = 20 → 295
    for (const period of ['week', 'month', 'all'] as const) {
      const window = resolveXpWindow(period, undefined)!;
      const ranking = await new DailyChallengeRankingRepository().getRanking(ids.m1, window.start, window.end, ids.s, period);
      const card = await new StudentExperienceService().getExperience(ids.sUser, { monitorId: ids.m1, period });
      const mine = ranking.ranking.find((item) => item.studentId === ids.s)!;
      assert.equal(card.totalXp, mine.score, `${period}: card ${card.totalXp} × ranking ${mine.score}`);
      assert.equal(ranking.currentStudent.score, mine.score);
      if (period !== 'month') { assert.equal(mine.score, 295, `${period}: XP esperado`); assert.deepEqual(card.breakdown, { dailyChallengeXp: 220, streakBonusXp: 20, practiceXp: 35, simulatedXp: 20, flashcardXp: 20 }); }
    }
    // sem monitorId o card é global (soma também o monitor 2): +2 flashcards = 305; é o escopo diferente documentado, não uma divergência
    assert.equal((await new StudentExperienceService().getExperience(ids.sUser, { period: 'all' })).totalXp, 305);
    // mês inválido: erro explícito (antes caía em "tudo")
    await assert.rejects(() => new StudentExperienceService().getExperience(ids.sUser, { period: 'month', month: '2026-13' }), /INVALID_MONTH/);
  } finally {
    await x(`DELETE FROM student_flashcard_review_logs WHERE student_id = $1::uuid`, ids.s); await x(`DELETE FROM daily_challenge_attempts WHERE student_id = $1::uuid`, ids.s);
    await x(`DELETE FROM student_question_attempts WHERE student_id = $1::uuid`, ids.s); await x(`DELETE FROM daily_challenges WHERE monitor_id IN ($1::uuid, $2::uuid)`, ids.m1, ids.m2);
    await x(`DELETE FROM flashcards WHERE monitor_id IN ($1::uuid, $2::uuid)`, ids.m1, ids.m2); await x(`DELETE FROM questions WHERE monitor_id IN ($1::uuid, $2::uuid)`, ids.m1, ids.m2);
    await x(`DELETE FROM monitors WHERE id IN ($1::uuid, $2::uuid)`, ids.m1, ids.m2); await x(`DELETE FROM students WHERE id = $1::uuid`, ids.s); await x(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher);
    await prisma.$disconnect();
  }
});
