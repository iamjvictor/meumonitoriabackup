/**
 * CA5 (Postgres real): trechos de transcrição de curso só voltam para aluno com matrícula ativa no curso
 * (ou dono/sistema explícito). Aluno do monitor sem matrícula, revogada, vencida ou futura não recupera.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const embedding = Array.from({ length: 2048 }, (_, i) => (i === 0 ? 1 : 0));

async function seed() {
  const { prisma } = await import('../../lib/prisma.js');
  const id = () => randomUUID();
  const t = { teacher: id(), monitor: id(), subject: id(), course: id(), otherCourse: id(), courseDoc: id(), baseDoc: id(), otherDoc: id() };
  const students = { active: id(), none: id(), revoked: id(), expired: id(), future: id(), otherCourseOnly: id() };
  const q = (sql: string, ...v: unknown[]) => prisma.$executeRawUnsafe(sql, ...v);
  await q(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'T', $2, $2, 'a', $2, now(), now())`, t.teacher, `t-${t.teacher}`);
  await q(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.monitor, t.teacher);
  await q(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'S', 0, now())`, t.subject, t.monitor);
  for (const course of [t.course, t.otherCourse]) await q(`INSERT INTO video_courses (id, teacher_id, monitor_id, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, now())`, course, t.teacher, t.monitor);
  for (const s of Object.values(students)) await q(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'A', $2, now())`, s, `${s}@x.test`);
  const enroll = (student: string, course: string, extra: string) => q(`INSERT INTO video_course_enrollments (id, student_id, course_id, status, starts_at, ends_at, revoked_at, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, ${extra}, now())`, student, course);
  await enroll(students.active, t.course, `'ACTIVE', now() - interval '1 day', now() + interval '30 days', NULL`);
  await enroll(students.revoked, t.course, `'ACTIVE', now() - interval '1 day', NULL, now() - interval '1 hour'`);
  await enroll(students.expired, t.course, `'ACTIVE', now() - interval '60 days', now() - interval '1 day', NULL`);
  await enroll(students.future, t.course, `'ACTIVE', now() + interval '1 day', NULL, NULL`);
  await enroll(students.otherCourseOnly, t.otherCourse, `'ACTIVE', now() - interval '1 day', NULL, NULL`);
  const doc = (docId: string, tag: string, course: string | null) => q(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, source_course_id, updated_at)
    VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"DocumentTag", 'x', $6, 'text/plain', 1, 'READY', $7::uuid, now())`, docId, t.teacher, t.monitor, t.subject, tag, `p/${docId}`, course);
  await doc(t.baseDoc, 'KNOWLEDGE_BASE', null);
  await doc(t.courseDoc, 'VIDEO_TRANSCRIPT', t.course);
  await doc(t.otherDoc, 'VIDEO_TRANSCRIPT', t.otherCourse);
  for (const [docId, content] of [[t.baseDoc, 'apostila: ligação iônica'], [t.courseDoc, 'aula 1 03:10: ligação iônica explicada'], [t.otherDoc, 'outro curso: ligação iônica']] as const) {
    await q(`INSERT INTO document_chunks (id, document_id, teacher_id, monitor_id, subject_id, chunk_index, content, content_hash, char_count, status, embedding, updated_at)
      VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, 0, $5, md5($5), length($5), 'READY', $6::vector, now())`, docId, t.teacher, t.monitor, t.subject, content, JSON.stringify(embedding));
  }
  return { prisma, t, students };
}

test('CA5: acesso a trechos de curso por matrícula ativa, na query de recuperação', { skip }, async () => {
  const { searchReadyKnowledgeChunks } = await import('../knowledge-retrieval.repository.js');
  const { t, students } = await seed();
  const docs = async (viewer: Parameters<typeof searchReadyKnowledgeChunks>[0]['viewer']) =>
    (await searchReadyKnowledgeChunks({ viewer, teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject, queryText: 'ligação iônica', queryEmbedding: embedding, limit: 10 }))
      .map((c) => c.documentId).sort();
  const base = [t.baseDoc];
  assert.deepEqual(await docs({ kind: 'student', studentId: students.active }), [t.baseDoc, t.courseDoc].sort());
  for (const s of [students.none, students.revoked, students.expired, students.future]) assert.deepEqual(await docs({ kind: 'student', studentId: s }), base, `aluno ${s}`);
  assert.deepEqual(await docs({ kind: 'student', studentId: students.otherCourseOnly }), [t.baseDoc, t.otherDoc].sort());
  assert.deepEqual(await docs({ kind: 'owner' }), [t.baseDoc, t.courseDoc, t.otherDoc].sort());
  assert.deepEqual(await docs(undefined), base, 'sem viewer: nenhum trecho de curso');
  const withCourse = await searchReadyKnowledgeChunks({ viewer: { kind: 'student', studentId: students.active }, teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject, queryEmbedding: embedding });
  assert.equal(withCourse.find((c) => c.documentId === t.courseDoc)?.sourceCourseId, t.course);
});

test('R10: o provider do chat busca com o aluno como viewer e marca o resultado como restrito', async () => {
  const { KnowledgeRetrievalChatProvider } = await import('../../modules/chat/rag/providers/knowledge-retrieval-chat.provider.js') as any;
  let seen: any;
  const retrieval = { async search(input: any) { seen = input; const c = { chunkId: 'c', documentId: 'd', blockId: null, pageStart: null, pageEnd: null, content: 'x', fusedScore: 0.9, similarity: 0.9, sourceCourseId: 'course-1' }; return { citations: [c], candidates: [c], contextBlocks: [] }; } };
  const embeddings = { async createEmbeddings() { return [[1, 0]]; } };
  const provider = new KnowledgeRetrievalChatProvider(embeddings, retrieval);
  const result = await provider.retrieve({ message: 'oi', history: [], questionContext: null, studentId: 'stu-1', teacherId: 't', monitorId: 'm', subjectId: 's', topicId: null });
  assert.deepEqual(seen.viewer, { kind: 'student', studentId: 'stu-1' });
  assert.equal(result.restricted, true);
});
