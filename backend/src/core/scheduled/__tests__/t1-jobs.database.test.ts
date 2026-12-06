import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureLeaseTable } from './ensure-lease-table.js';
import Fastify from 'fastify';
import { ScheduledLeaseStore } from '../scheduled-lease.js';
import { createEmailOutboxJob } from '../jobs/email-outbox.job.js';
import { createChatImagesCleanupJob } from '../jobs/chat-images-cleanup.job.js';
import { scheduledRoutes } from '../scheduled-routes.js';
import { signFakeOidcToken, verifyFakeOidcToken } from '../../tasks/__tests__/helpers/fake-oidc.js';

const url = process.env.SCHEDULED_TEST_DATABASE_URL;
const input = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 20000, batchSize: 10 });

test.before(() => ensureLeaseTable(process.env.SCHEDULED_TEST_DATABASE_URL));
test('jobs are serialized, repeatable and protected by route auth', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const store = new ScheduledLeaseStore(pool);
  let sendCount = 0, imageCount = 0, emailPending = true, imagePending = true;
  let ready!: () => void; let unblock!: () => void;
  const entered = new Promise<void>((resolve) => { ready = resolve; });
  const pause = new Promise<void>((resolve) => { unblock = resolve; });
  const email = createEmailOutboxJob({ store, listPending: async () => emailPending ? [{ id: '1' }] : [], process: async () => { ready(); await pause; if (!emailPending) return { claimed: false }; emailPending = false; sendCount++; return { claimed: true, status: 'ACCEPTED' }; } });
  const images = createChatImagesCleanupJob({ store, deleteExpired: async () => { if (!imagePending) return { selected: 0, deleted: 0 }; imagePending = false; imageCount++; return { selected: 1, deleted: 1 }; } });
  const app = Fastify(); const base = 'https://example.invalid'; const sa = 'scheduler@example.invalid';
  await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: async (name) => name === 'email-outbox' ? email(input()) : images(input()) });
  const call = (name: string, emailAddress = sa) => { const path = `/internal/scheduled/${name}`; return app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${signFakeOidcToken({ email: emailAddress, aud: `${base}${path}` })}` } }); };
  for (const name of ['email-outbox', 'chat-images-cleanup']) {
    assert.equal((await app.inject({ method: 'POST', url: `/internal/scheduled/${name}` })).statusCode, 401);
    assert.equal((await call(name, 'other@example.invalid')).statusCode, 403);
  }
  const first = call('email-outbox'); await entered;
  assert.deepEqual((await call('email-outbox')).json(), { processed: 0, skipped: 1, failed: 0 });
  unblock(); assert.deepEqual((await first).json(), { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual((await call('email-outbox')).json(), { processed: 0, skipped: 0, failed: 0 });
  assert.deepEqual((await call('chat-images-cleanup')).json(), { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual((await call('chat-images-cleanup')).json(), { processed: 0, skipped: 0, failed: 0 });
  assert.equal(sendCount, 1); assert.equal(imageCount, 1);
  await app.close(); await pool.end();
});

test('both jobs skip overlapping calls and respect deadlines', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool);
  let ready!: () => void; let unblock!: () => void; let calls = 0;
  const entered = new Promise<void>((resolve) => { ready = resolve; }); const pause = new Promise<void>((resolve) => { unblock = resolve; });
  const images = createChatImagesCleanupJob({ store, deleteExpired: async () => { calls++; ready(); await pause; return { selected: 0, deleted: 0 }; } });
  const first = images(input()); await entered;
  assert.deepEqual(await images(input()), { processed: 0, skipped: 1, failed: 0 });
  unblock(); await first;
  assert.deepEqual(await images({ ...input(), deadlineAt: Date.now() - 1 }), { processed: 0, skipped: 0, failed: 0 });
  assert.equal(calls, 1);
  const email = createEmailOutboxJob({ store, listPending: async () => [{ id: '1' }], process: async () => { throw new Error('should not process'); } });
  assert.deepEqual(await email({ ...input(), deadlineAt: Date.now() - 1 }), { processed: 0, skipped: 1, failed: 0 });
  await pool.end();
});

test('infrastructure errors propagate and image storage failures are counted', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool);
  const email = createEmailOutboxJob({ store, listPending: async () => { throw new Error('database unavailable'); }, process: async () => ({ claimed: false }) });
  await assert.rejects(email(input()), /database unavailable/);
  const images = createChatImagesCleanupJob({ store, deleteExpired: async () => ({ selected: 1, deleted: 0 }) });
  assert.deepEqual(await images(input()), { processed: 0, skipped: 0, failed: 1 });
  await pool.end();
});

test('real outbox claim and fake provider prevent a second send', { skip: !url }, async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
  const { prisma } = await import('../../../lib/prisma.js');
  const { EmailOutboxCipher } = await import('../../../modules/email/outbox-crypto.js');
  const { EmailOutboxRepository } = await import('../../../modules/email/outbox.repository.js');
  const { EmailOutboxProcessor, PrismaEmailOutboxStore } = await import('../../../modules/email/outbox.processor.js');
  const { ResendEmailProvider } = await import('../../../modules/email/resend-email.provider.js');
  const cipher = new EmailOutboxCipher(Buffer.alloc(32, 4).toString('base64'));
  const key = `scheduled-${Date.now()}`;
  await prisma.emailOutboxMessage.create({ data: { environment: 'SANDBOX', idempotencyKey: key, purpose: 'TEST', recipientHash: 'fake', encryptedPayload: cipher.encrypt({ from: 'a@example.test', to: 'b@example.test', subject: 'Test', html: '<p>Test</p>' }) } });
  let sends = 0;
  const provider = new ResendEmailProvider('fake', async () => { sends++; return new Response(JSON.stringify({ id: 'fake-id' }), { status: 200 }); });
  const repository = new EmailOutboxRepository(cipher, prisma, 'SANDBOX');
  const processor = new EmailOutboxProcessor(new PrismaEmailOutboxStore('SANDBOX', prisma), cipher, provider);
  const pool = new pg.Pool({ connectionString: url });
  const job = createEmailOutboxJob({ store: new ScheduledLeaseStore(pool), listPending: (limit) => repository.listPending(limit), process: (id) => processor.process(id) });
  assert.deepEqual(await job(input()), { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await job(input()), { processed: 0, skipped: 0, failed: 0 });
  assert.equal(sends, 1);
  assert.equal((await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { environment_idempotencyKey: { environment: 'SANDBOX', idempotencyKey: key } } })).status, 'ACCEPTED');
  await pool.end(); await prisma.$disconnect();
});

test('cleanup service and repository delete an expired image only once', { skip: !url }, async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
  const { ChatImageAttachmentRepository } = await import('../../../modules/chat/repositories/chat-image-attachment.repository.js');
  const { ChatImageCleanupService } = await import('../../../modules/chat/services/chat-image-cleanup.service.js');
  let present = true, removals = 0;
  const database = { chatImageAttachment: { findMany: async () => present ? [{ id: 'image-1', storagePath: 'image-1' }] : [], delete: async () => { present = false; }, create: async () => ({}), findFirst: async () => null } };
  const storage = { remove: async () => { removals++; return { error: null }; }, upload: async () => ({ error: null }), download: async () => ({ data: null, error: null }) };
  const service = new ChatImageCleanupService(new ChatImageAttachmentRepository(database, storage));
  const pool = new pg.Pool({ connectionString: url });
  const job = createChatImagesCleanupJob({ store: new ScheduledLeaseStore(pool), deleteExpired: (now, limit) => service.deleteExpired(now, limit) });
  assert.deepEqual(await job(input()), { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await job(input()), { processed: 0, skipped: 0, failed: 0 });
  assert.equal(removals, 1);
  await pool.end();
});

test('aborted jobs do not start and route returns 500 on database failure', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); let calls = 0;
  const email = createEmailOutboxJob({ store, listPending: async () => { calls++; throw new Error('database failure'); }, process: async () => ({ claimed: false }) });
  const controller = new AbortController(); controller.abort(new Error('stopped'));
  await assert.rejects(email({ ...input(), signal: controller.signal }), /stopped/); assert.equal(calls, 0);
  const base = 'https://example.invalid'; const sa = 'scheduler@example.invalid'; const path = '/internal/scheduled/email-outbox';
  const app = Fastify();
  await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: () => email(input()) });
  const response = await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${signFakeOidcToken({ email: sa, aud: `${base}${path}` })}` } });
  assert.equal(response.statusCode, 500);
  await app.close(); await pool.end();
});

test('email item errors are counted without dropping the rest of the batch', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); const seen: string[] = [];
  const job = createEmailOutboxJob({ store, listPending: async () => [{ id: 'bad' }, { id: 'good' }], process: async (id) => { seen.push(id); if (id === 'bad') throw new Error('invalid item'); return { claimed: true, status: 'ACCEPTED' }; } });
  assert.deepEqual(await job(input()), { processed: 1, skipped: 0, failed: 1 });
  assert.deepEqual(seen, ['bad', 'good']); await pool.end();
});

test('expired image row is deleted once in PostgreSQL with fake storage', { skip: !url }, async () => {
  const { randomUUID } = await import('node:crypto');
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
  const { prisma } = await import('../../../lib/prisma.js');
  const { ChatImageAttachmentRepository } = await import('../../../modules/chat/repositories/chat-image-attachment.repository.js');
  const { ChatImageCleanupService } = await import('../../../modules/chat/services/chat-image-cleanup.service.js');
  const uuid = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Test', email: `${uuid}@example.test`, username: uuid, area: 'test', pageSlug: uuid, termsAcceptedAt: new Date() } });
  const student = await prisma.student.create({ data: { userId: randomUUID(), fullName: 'Test', email: `${randomUUID()}@example.test` } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'Test' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: 'Test', position: 1 } });
  const image = await prisma.chatImageAttachment.create({ data: { userId: student.userId, studentId: student.id, monitorId: monitor.id, subjectId: subject.id, storagePath: uuid, mimeType: 'image/png', sizeBytes: 1, width: 1, height: 1, checksum: 'a'.repeat(64), expiresAt: new Date(0) } });
  let removals = 0; const storage = { remove: async () => { removals++; return { error: null }; }, upload: async () => ({ error: null }), download: async () => ({ data: null, error: null }) };
  const service = new ChatImageCleanupService(new ChatImageAttachmentRepository(prisma, storage));
  const pool = new pg.Pool({ connectionString: url }); const job = createChatImagesCleanupJob({ store: new ScheduledLeaseStore(pool), deleteExpired: (now, limit) => service.deleteExpired(now, limit) });
  assert.equal((await job(input())).processed, 1); assert.equal((await job(input())).processed, 0); assert.equal(removals, 1);
  assert.equal(await prisma.chatImageAttachment.findUnique({ where: { id: image.id } }), null);
  await pool.end(); await prisma.$disconnect();
});

test('image cleanup continues past an item failure when item operations are provided', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); const seen: string[] = [];
  const job = createChatImagesCleanupJob({ store, deleteExpired: async () => ({ selected: 0, deleted: 0 }), listExpired: async () => [{ id: 'bad', storagePath: 'bad' }, { id: 'good', storagePath: 'good' }], deleteItem: async (item) => { seen.push(item.id); if (item.id === 'bad') throw new Error('storage item failure'); return true; } });
  assert.deepEqual(await job(input()), { processed: 1, skipped: 0, failed: 1 }); assert.deepEqual(seen, ['bad', 'good']); await pool.end();
});
