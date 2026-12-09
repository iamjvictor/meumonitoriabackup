/**
 * Anexo de imagem do chat com Postgres real. Requer VIDEO_TEST_DATABASE_URL == DATABASE_URL (banco descartável).
 * Cobre: professor na pré-visualização recebe recusa sem gravar; aluno anexa e recupera; outro usuário/aluno não acessa.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !(url && process.env.DATABASE_URL === url) && 'defina VIDEO_TEST_DATABASE_URL igual a DATABASE_URL (banco descartável)';

function fakeStorage(store: Map<string, Buffer>) {
  return {
    async upload(path: string, body: Buffer) { store.set(path, body); return { error: null }; },
    async download(path: string) { const b = store.get(path); return { data: b ? new Blob([new Uint8Array(b)]) : null, error: null }; },
    async remove(paths: string[]) { for (const p of paths) store.delete(p); return { error: null }; },
  };
}

test('anexo do chat: pré-visualização recusada; aluno anexa e recupera; outros não acessam', { skip }, async () => {
  const { prisma } = await import('../../../lib/prisma.js');
  const { ChatImageAttachmentRepository } = await import('./chat-image-attachment.repository.js');
  const { teacherPreviewStudentId } = await import('../ports/chat-access.port.js');
  const q = (sql: string, ...v: unknown[]) => prisma.$executeRawUnsafe(sql, ...v);
  const id = () => randomUUID();
  const t = { teacher: id(), teacherUser: id(), monitor: id(), subject: id(), student: id(), studentUser: id(), otherStudent: id() };
  await q(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, $2::uuid, 'T', $3, $3, 'a', $3, now(), now())`, t.teacher, t.teacherUser, `t-${t.teacher}@example.test`);
  await q(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.monitor, t.teacher);
  await q(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'S', 0, now())`, t.subject, t.monitor);
  for (const s of [t.student, t.otherStudent]) await q(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'A', $2, now())`, s, `${s}@example.test`);

  const store = new Map<string, Buffer>();
  const repo = new ChatImageAttachmentRepository(prisma as any, fakeStorage(store) as any);
  const bytes = Buffer.from('fake-png-bytes');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const scopeOf = (studentId: string) => ({ studentId, monitorId: t.monitor, subjectId: t.subject });

  // 1) Professor na pré-visualização: recusa, nada gravado, nenhum cast de id não UUID.
  const previewId = teacherPreviewStudentId(t.teacherUser);
  await assert.rejects(repo.create({ userId: t.teacherUser, mimeType: 'image/png', width: 10, height: 10, bytes, ...scopeOf(previewId) }), /CHAT_IMAGE_NOT_AVAILABLE_IN_PREVIEW/);
  assert.equal(await repo.findAuthorized({ attachmentId: id(), userId: t.teacherUser, ...scopeOf(previewId) }), null);
  assert.equal(store.size, 0);
  assert.equal((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM chat_image_attachments WHERE user_id = $1::uuid`, t.teacherUser))[0]!.n, 0n);

  // 2) Aluno anexa e recupera como antes.
  const saved = await repo.create({ userId: t.studentUser, mimeType: 'image/png', width: 10, height: 10, bytes, ...scopeOf(t.student) });
  assert.equal(saved.checksum, checksum);
  const own = await repo.loadAuthorizedImage({ attachmentId: saved.id, userId: t.studentUser, ...scopeOf(t.student) });
  assert.equal(own?.bytes.toString(), bytes.toString());

  // 3) Outro usuário e outro aluno não acessam.
  assert.equal(await repo.loadAuthorizedImage({ attachmentId: saved.id, userId: id(), ...scopeOf(t.student) }), null);
  assert.equal(await repo.loadAuthorizedImage({ attachmentId: saved.id, userId: t.studentUser, ...scopeOf(t.otherStudent) }), null);
});
