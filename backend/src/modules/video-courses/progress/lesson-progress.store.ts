import type { PrismaClient } from '@prisma/client';
import { nextProgress, type NextProgress, type ProgressRow, type ProgressRowWithIds, type Pulse } from './lesson-progress.js';

export interface LessonProgressStore {
  applyHeartbeat(input: { studentId: string; courseId: string; lessonId: string; durationSeconds: number | null; pulse: Pulse; now: Date }): Promise<NextProgress>;
  listForCourses(studentId: string, courseIds: string[]): Promise<ProgressRowWithIds[]>;
  get(studentId: string, lessonId: string): Promise<ProgressRow | null>;
}

type DbRow = { position_seconds: number; watched_seconds: number; last_heartbeat_at: Date | null; completed_at: Date | null; updated_at: Date };
const toRow = (r: DbRow): ProgressRow => ({ positionSeconds: Number(r.position_seconds), watchedSeconds: Number(r.watched_seconds), lastHeartbeatAt: r.last_heartbeat_at, completedAt: r.completed_at, updatedAt: r.updated_at });

/** Postgres: a linha do aluno+aula é travada (FOR UPDATE) durante o pulso, então pulsos concorrentes (inclusive de outra instância) são serializados. */
export class PrismaLessonProgressStore implements LessonProgressStore {
  constructor(private readonly db: PrismaClient) {}

  async applyHeartbeat(input: Parameters<LessonProgressStore['applyHeartbeat']>[0]): Promise<NextProgress> {
    const { studentId, courseId, lessonId, durationSeconds, pulse, now } = input;
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO video_course_lesson_progress (student_id, course_id, lesson_id, updated_at) VALUES (${studentId}::uuid, ${courseId}::uuid, ${lessonId}::uuid, ${now}) ON CONFLICT (student_id, lesson_id) DO NOTHING`;
      const [current] = await tx.$queryRaw<DbRow[]>`SELECT position_seconds, watched_seconds, last_heartbeat_at, completed_at, updated_at FROM video_course_lesson_progress WHERE student_id = ${studentId}::uuid AND lesson_id = ${lessonId}::uuid FOR UPDATE`;
      const result = nextProgress(toRow(current!), pulse, durationSeconds, now);
      if (result.changed) {
        const r = result.row;
        await tx.$executeRaw`UPDATE video_course_lesson_progress SET position_seconds = ${r.positionSeconds}, watched_seconds = ${r.watchedSeconds}, last_heartbeat_at = ${r.lastHeartbeatAt}, completed_at = ${r.completedAt}, updated_at = ${now} WHERE student_id = ${studentId}::uuid AND lesson_id = ${lessonId}::uuid`;
      }
      return result;
    });
  }

  async listForCourses(studentId: string, courseIds: string[]): Promise<ProgressRowWithIds[]> {
    if (!courseIds.length) return [];
    const rows = await this.db.videoCourseLessonProgress.findMany({ where: { studentId, courseId: { in: courseIds } } });
    return rows.map((r) => ({ studentId: r.studentId, courseId: r.courseId, lessonId: r.lessonId, positionSeconds: r.positionSeconds, watchedSeconds: r.watchedSeconds, lastHeartbeatAt: r.lastHeartbeatAt, completedAt: r.completedAt, updatedAt: r.updatedAt }));
  }

  async get(studentId: string, lessonId: string): Promise<ProgressRow | null> {
    const r = await this.db.videoCourseLessonProgress.findUnique({ where: { studentId_lessonId: { studentId, lessonId } } });
    return r ? { positionSeconds: r.positionSeconds, watchedSeconds: r.watchedSeconds, lastHeartbeatAt: r.lastHeartbeatAt, completedAt: r.completedAt, updatedAt: r.updatedAt } : null;
  }
}

/** Para testes de rota sem banco: mesma regra (nextProgress), em memória. */
export class InMemoryLessonProgressStore implements LessonProgressStore {
  readonly rows = new Map<string, ProgressRowWithIds>();
  private key = (studentId: string, lessonId: string) => `${studentId}:${lessonId}`;
  async applyHeartbeat(input: Parameters<LessonProgressStore['applyHeartbeat']>[0]): Promise<NextProgress> {
    const k = this.key(input.studentId, input.lessonId); const prev = this.rows.get(k) ?? null;
    const result = nextProgress(prev, input.pulse, input.durationSeconds, input.now);
    if (result.changed) this.rows.set(k, { ...result.row, studentId: input.studentId, courseId: input.courseId, lessonId: input.lessonId });
    return result;
  }
  async listForCourses(studentId: string, courseIds: string[]) { return [...this.rows.values()].filter((r) => r.studentId === studentId && courseIds.includes(r.courseId)); }
  async get(studentId: string, lessonId: string) { return this.rows.get(this.key(studentId, lessonId)) ?? null; }
}
