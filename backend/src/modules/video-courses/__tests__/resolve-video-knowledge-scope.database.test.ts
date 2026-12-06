import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { resolveVideoKnowledgeScope } from '../resolve-video-knowledge-scope.js';

const url = process.env.VIDEO_SCOPE_TEST_DATABASE_URL;
test('resolveVideoKnowledgeScope: prioridade do módulo, fallback do curso e escopo ausente (Postgres)', { skip: !url && 'defina VIDEO_SCOPE_TEST_DATABASE_URL para um Postgres descartável' }, async () => {
  const parsed = new URL(url!);
  assert.equal(parsed.pathname, '/video_scope_test', 'a URL deve apontar ao banco descartável video_scope_test');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  const id = () => randomUUID();
  try {
    const addCase = async (monitorId: string | null, courseSubject: string | null, moduleSubject: string | null) => {
      const courseId = id(); const moduleId = id(); const lessonId = id(); const videoId = id(); const teacherId = id();
      const userId = id();
      await db.$executeRaw`INSERT INTO teachers (id,user_id,full_name,email,username,area,page_slug,terms_accepted_at,updated_at) VALUES (${teacherId}::uuid,${userId}::uuid,'Fixture',${`${teacherId}@test.invalid`},${teacherId},'Fixture',${teacherId},now(),now())`;
      if (monitorId) await db.$executeRaw`INSERT INTO monitors (id,teacher_id,name,updated_at) VALUES (${monitorId}::uuid,${teacherId}::uuid,'Fixture monitor',now())`;
      if (courseSubject && monitorId) await db.$executeRaw`INSERT INTO monitor_subjects (id,monitor_id,name,position,updated_at) VALUES (${courseSubject}::uuid,${monitorId}::uuid,'Course subject',0,now())`;
      if (moduleSubject && monitorId) await db.$executeRaw`INSERT INTO monitor_subjects (id,monitor_id,name,position,updated_at) VALUES (${moduleSubject}::uuid,${monitorId}::uuid,'Module subject',1,now())`;
      await db.$executeRaw`INSERT INTO video_courses (id,teacher_id,monitor_id,subject_id,updated_at) VALUES (${courseId}::uuid,${teacherId}::uuid,${monitorId}::uuid,${courseSubject}::uuid,now())`;
      await db.$executeRaw`INSERT INTO video_course_modules (id,course_id,subject_id,title,updated_at) VALUES (${moduleId}::uuid,${courseId}::uuid,${moduleSubject}::uuid,'Fixture module',now())`;
      await db.$executeRaw`INSERT INTO video_course_lessons (id,module_id,title,updated_at) VALUES (${lessonId}::uuid,${moduleId}::uuid,'Fixture lesson',now())`;
      await db.$executeRaw`INSERT INTO video_course_videos (id,lesson_id,storage_key,content_type,file_name,upload_expires_at,updated_at) VALUES (${videoId}::uuid,${lessonId}::uuid,${`fixture/${videoId}.mp4`},'video/mp4','fixture.mp4',now(),now())`;
      return { courseId, lessonId, videoId, teacherId };
    };
    const courseSubject = id(); const moduleSubject = id(); const moduleMonitorId = id();
    const moduleCase = await addCase(moduleMonitorId, courseSubject, moduleSubject);
    assert.deepEqual(await resolveVideoKnowledgeScope(db, moduleCase.videoId), { ok: true, teacherId: moduleCase.teacherId, monitorId: moduleMonitorId, subjectId: moduleSubject, courseId: moduleCase.courseId, lessonId: moduleCase.lessonId });
    const fallbackMonitorId = id(); const fallbackSubject = id();
    const courseFallback = await addCase(fallbackMonitorId, fallbackSubject, null);
    assert.deepEqual(await resolveVideoKnowledgeScope(db, courseFallback.videoId), { ok: true, teacherId: courseFallback.teacherId, monitorId: fallbackMonitorId, subjectId: fallbackSubject, courseId: courseFallback.courseId, lessonId: courseFallback.lessonId });
    const noMonitor = await addCase(null, null, null);
    assert.deepEqual(await resolveVideoKnowledgeScope(db, noMonitor.videoId), { ok: false, reason: 'MISSING_MONITOR' });
    const noSubject = await addCase(id(), null, null);
    assert.deepEqual(await resolveVideoKnowledgeScope(db, noSubject.videoId), { ok: false, reason: 'MISSING_SUBJECT' });
  } finally { await db.$disconnect(); await pool.end(); }
});
