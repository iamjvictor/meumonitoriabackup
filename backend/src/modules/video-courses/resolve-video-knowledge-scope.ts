import type { PrismaClient } from '@prisma/client';

type ScopeDb = Pick<PrismaClient, '$queryRaw'>;
export type VideoKnowledgeScope =
  | { ok: true; teacherId: string; monitorId: string; subjectId: string; courseId: string; lessonId: string }
  | { ok: false; reason: 'MISSING_MONITOR' | 'MISSING_SUBJECT' };

export async function resolveVideoKnowledgeScope(db: ScopeDb, videoId: string): Promise<VideoKnowledgeScope> {
  const [row] = await db.$queryRaw<Array<{ teacherId: string; monitorId: string | null; subjectId: string | null; courseSubjectId: string | null; moduleSubjectId: string | null; courseId: string; lessonId: string }>>`
    SELECT c.teacher_id AS "teacherId", c.monitor_id AS "monitorId",
      c.subject_id AS "courseSubjectId", m.subject_id AS "moduleSubjectId",
      COALESCE(m.subject_id, c.subject_id) AS "subjectId", c.id AS "courseId", l.id AS "lessonId"
    FROM video_course_videos v
    JOIN video_course_lessons l ON l.id = v.lesson_id
    JOIN video_course_modules m ON m.id = l.module_id
    JOIN video_courses c ON c.id = m.course_id
    WHERE v.id = ${videoId}::uuid
  `;
  if (!row?.monitorId) return { ok: false, reason: 'MISSING_MONITOR' };
  if (!row.subjectId) return { ok: false, reason: 'MISSING_SUBJECT' };
  return { ok: true, teacherId: row.teacherId, monitorId: row.monitorId, subjectId: row.subjectId, courseId: row.courseId, lessonId: row.lessonId };
}
