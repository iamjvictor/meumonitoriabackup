/**
 * Pré-visualização do professor (Postgres real): o professor dono conversa com o próprio monitor e o RAG
 * recupera o material (inclusive trechos de curso), sem cast de id não UUID. O aluno continua filtrado por
 * matrícula, como antes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ChatRagResult } from '../rag/models/chat-rag.model.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const embedding: number[] = Array.from({ length: 2048 }, (_, i) => (i === 0 ? 1 : 0));

async function seed() {
  const { prisma } = await import('../../../lib/prisma.js');
  const id = () => randomUUID();
  const t = { teacher: id(), teacherUser: id(), monitor: id(), subject: id(), course: id(), courseDoc: id(), baseDoc: id() };
  const students = { enrolled: id(), notEnrolled: id() };
  const q = (sql: string, ...v: unknown[]) => prisma.$executeRawUnsafe(sql, ...v);
  await q(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, $2::uuid, 'T', $3, $3, 'a', $3, now(), now())`, t.teacher, t.teacherUser, `t-${t.teacher}@example.test`);
  await q(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.monitor, t.teacher);
  await q(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'S', 0, now())`, t.subject, t.monitor);
  await q(`INSERT INTO video_courses (id, teacher_id, monitor_id, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, now())`, t.course, t.teacher, t.monitor);
  for (const s of Object.values(students)) await q(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'A', $2, now())`, s, `${s}@example.test`);
  await q(`INSERT INTO video_course_enrollments (id, student_id, course_id, status, starts_at, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'ACTIVE', now() - interval '1 day', now())`, students.enrolled, t.course);
  const doc = (docId: string, tag: string, course: string | null) => q(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, source_course_id, updated_at)
    VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"DocumentTag", 'x', $6, 'text/plain', 1, 'READY', $7::uuid, now())`, docId, t.teacher, t.monitor, t.subject, tag, `p/${docId}`, course);
  await doc(t.baseDoc, 'KNOWLEDGE_BASE', null);
  await doc(t.courseDoc, 'VIDEO_TRANSCRIPT', t.course);
  for (const [docId, content] of [[t.baseDoc, 'apostila: a constante de Zorkon vale 42'], [t.courseDoc, 'aula 1: a constante de Zorkon explicada']] as const) {
    await q(`INSERT INTO document_chunks (id, document_id, teacher_id, monitor_id, subject_id, chunk_index, content, content_hash, char_count, status, embedding, updated_at)
      VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, 0, $5, md5($5), length($5), 'READY', $6::vector, now())`, docId, t.teacher, t.monitor, t.subject, content, JSON.stringify(embedding));
  }
  return { prisma, t, students };
}

async function chatRetrieve(
  scope: { studentId: string; teacherId: string; monitorId: string; subjectId: string },
  createEmbeddings = async () => [embedding],
  message = 'Quanto vale a constante de Zorkon?',
) {
  const { KnowledgeRetrievalChatProvider } = await import('../rag/providers/knowledge-retrieval-chat.provider.js');
  const { KnowledgeRetrievalService } = await import('../../../services/knowledge-retrieval.service.js');
  const embeddings = { createEmbeddings };
  const provider = new KnowledgeRetrievalChatProvider(embeddings, new KnowledgeRetrievalService());
  return provider.retrieve({ message, history: [], questionContext: null, topicId: null, ...scope });
}

const docIds = (result: ChatRagResult) => [...new Set(result.citations.map(c => c.documentId))].sort();

test('professor dono: escopo de pré-visualização recupera o material do monitor, inclusive trechos de curso', { skip }, async () => {
  const { PrismaChatAccessRepository } = await import('../repositories/prisma-chat-access.repository.js');
  const { prisma, t } = await seed();
  const scope = await new PrismaChatAccessRepository(prisma).resolveChatScope({ userId: t.teacherUser, monitorId: t.monitor, subjectId: t.subject });
  assert.ok(scope);
  assert.match(scope.studentId, /^teacher-preview:/);
  const result = await chatRetrieve(scope);
  assert.equal(result.used, true);
  assert.deepEqual(docIds(result), [t.baseDoc, t.courseDoc].sort());
});

test('aluno: matriculado recupera base + curso; sem matrícula só a base (comportamento inalterado)', { skip }, async () => {
  const { t, students } = await seed();
  const common = { teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject };
  assert.deepEqual(docIds(await chatRetrieve({ studentId: students.enrolled, ...common })), [t.baseDoc, t.courseDoc].sort());
  assert.deepEqual(docIds(await chatRetrieve({ studentId: students.notEnrolled, ...common })), [t.baseDoc]);
});

test('viewer de aluno com id não UUID não chega ao SQL: sem trechos de curso e sem erro 22P02', { skip }, async () => {
  const { searchReadyKnowledgeChunks } = await import('../../../repositories/knowledge-retrieval.repository.js');
  const { t } = await seed();
  const rows = await searchReadyKnowledgeChunks({ viewer: { kind: 'student', studentId: 'not-a-uuid' }, teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject, queryEmbedding: embedding, limit: 10 });
  assert.deepEqual([...new Set(rows.map((r) => r.documentId))], [t.baseDoc]);
});

test('knowledgeViewerForChat: prefixo de pré-visualização vira dono; aluno segue como aluno', async () => {
  const { knowledgeViewerForChat } = await import('../rag/providers/knowledge-retrieval-chat.provider.js');
  assert.deepEqual(knowledgeViewerForChat('teacher-preview:abc'), { kind: 'owner' });
  const student = randomUUID();
  assert.deepEqual(knowledgeViewerForChat(student), { kind: 'student', studentId: student });
});

test('Postgres: após três timeouts o texto correto é recuperado com os mesmos filtros de matrícula', { skip }, async () => {
  const { t, students } = await seed();
  const common = { teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject };
  let attempts = 0;
  const timeout = async (): Promise<number[][]> => {
    attempts++;
    throw Object.assign(new Error('tempo esgotado'), { name: 'EMBEDDING_TIMEOUT' });
  };
  const [enrolled, notEnrolled] = await Promise.all([
    chatRetrieve({ studentId: students.enrolled, ...common }, timeout),
    chatRetrieve({ studentId: students.notEnrolled, ...common }, timeout),
  ]);
  assert.equal(attempts, 6);
  assert.deepEqual(docIds(enrolled), [t.baseDoc, t.courseDoc].sort());
  assert.equal(enrolled.restricted, true);
  assert.deepEqual(docIds(notEnrolled), [t.baseDoc]);
  assert.equal(notEnrolled.restricted, false);
  assert.match(notEnrolled.context, /vale 42/);
  assert.doesNotMatch(notEnrolled.context, /aula 1/);
});

test('Postgres: fallback lexical ignora consulta sem correspondência', { skip }, async () => {
  const { t, students } = await seed();
  const result = await chatRetrieve({
    studentId: students.notEnrolled, teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject,
  }, async () => [], 'xilofone estelar');
  assert.equal(result.used, false);
  assert.deepEqual(docIds(result), []);
});
