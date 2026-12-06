import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
const authUrl = new URL('../../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string) => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role: 'teacher' }) });
const multipartBody = (parts: Array<{ name: string; value: string; filename?: string; type?: string }>) => {
  const boundary = `b-${randomUUID()}`;
  const body = parts.map((p) => `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ''}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ''}\r\n${p.value}\r\n`).join('') + `--${boundary}--\r\n`;
  return { payload: body, 'content-type': `multipart/form-data; boundary=${boundary}` };
};

test('student materials: only the monitor owner lists, uploads and deletes; invalid files never reach storage', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../lib/prisma.js');
  const { studentMaterialsRoutes } = await import('../student-materials.routes.js');
  const mkTeacher = async () => { const id = randomUUID(); return prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } }); };
  const owner = await mkTeacher(); const other = await mkTeacher();
  const monitor = await prisma.monitor.create({ data: { teacherId: owner.id, name: 'M', status: 'PUBLISHED' } });
  const otherMonitor = await prisma.monitor.create({ data: { teacherId: other.id, name: 'O', status: 'PUBLISHED' } });
  const stored = new Map<string, Buffer>(); let failRemove = false;
  const storage = { async upload(path: string, bytes: Buffer) { stored.set(path, bytes); return { error: null }; }, async remove(paths: string[]) { if (failRemove) return { error: new Error('down') }; paths.forEach((p) => stored.delete(p)); return { error: null }; } };
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(multipart, { limits: { fileSize: 60 * 1024 * 1024, files: 1 } });
  await app.register(studentMaterialsRoutes, { prefix: '/api/v1', storage });
  const base = `/api/v1/monitors/${monitor.id}/student-materials`;
  const upload = (user: ReturnType<typeof as> | undefined, parts: Parameters<typeof multipartBody>[0], monitorId = monitor.id) => { const { payload, 'content-type': contentType } = multipartBody(parts); return app.inject({ method: 'POST', url: `/api/v1/monitors/${monitorId}/student-materials`, headers: { ...(user ?? {}), 'content-type': contentType }, payload }); };
  const pdf = (title?: string) => [...(title ? [{ name: 'title', value: title }] : []), { name: 'file', value: '%PDF-1.4 conteudo', filename: 'apostila.pdf', type: 'application/pdf' }];
  try {
    // session and ownership
    assert.equal((await app.inject({ method: 'GET', url: base })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: base, headers: as(other.userId) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/monitors/not-a-uuid/student-materials', headers: as(owner.userId) })).statusCode, 400);
    assert.equal((await upload(undefined, pdf())).statusCode, 401);
    assert.equal((await upload(as(other.userId), pdf())).statusCode, 404);
    assert.equal(stored.size, 0, 'a non-owner never writes to storage');
    assert.deepEqual((await app.inject({ method: 'GET', url: base, headers: as(owner.userId) })).json(), { data: [] });

    // upload (title field before file, as the front sends) and list
    const created = await upload(as(owner.userId), pdf('  Apostila de Física '));
    assert.equal(created.statusCode, 201, created.body); const item = created.json().data;
    assert.deepEqual({ title: item.title, fileName: item.fileName, sizeBytes: item.sizeBytes }, { title: 'Apostila de Física', fileName: 'apostila.pdf', sizeBytes: 17 });
    assert.equal(stored.size, 1); assert.match([...stored.keys()][0]!, new RegExp(`^student-materials/${monitor.id}/[0-9a-f-]{36}\\.pdf$`));
    assert.equal((await upload(as(owner.userId), pdf())).json().data.title, 'apostila'); // title falls back to the file name
    assert.equal((await app.inject({ method: 'GET', url: base, headers: as(owner.userId) })).json().data.length, 2);

    // invalid files are refused before storage
    const writes = stored.size;
    assert.equal((await upload(as(owner.userId), [{ name: 'file', value: 'not a pdf', filename: 'fake.pdf', type: 'application/pdf' }])).statusCode, 400);
    assert.equal((await upload(as(owner.userId), [{ name: 'file', value: '%PDF-1.4', filename: 'a.txt', type: 'text/plain' }])).statusCode, 400);
    assert.equal((await upload(as(owner.userId), [{ name: 'title', value: 'x' }])).statusCode, 400);
    assert.equal(stored.size, writes);
    const big = await upload(as(owner.userId), [{ name: 'file', value: '%PDF-1.4' + 'x'.repeat(51 * 1024 * 1024), filename: 'big.pdf', type: 'application/pdf' }]);
    assert.equal(big.statusCode, 413, big.body); assert.equal(stored.size, writes);

    // delete: another teacher and other monitors cannot touch it; storage failure keeps the row
    assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(other.userId) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/monitors/${otherMonitor.id}/student-materials/${item.id}`, headers: as(other.userId) })).statusCode, 404);
    assert.equal(await prisma.studentMaterial.count({ where: { id: item.id } }), 1);
    failRemove = true; assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(owner.userId) })).statusCode, 502); failRemove = false;
    assert.equal(await prisma.studentMaterial.count({ where: { id: item.id } }), 1);
    assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(owner.userId) })).statusCode, 204);
    assert.equal(await prisma.studentMaterial.count({ where: { id: item.id } }), 0); assert.equal(stored.size, writes - 1);
    assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(owner.userId) })).statusCode, 404);
  } finally {
    await app.close(); await prisma.studentMaterial.deleteMany({ where: { monitorId: { in: [monitor.id, otherMonitor.id] } } });
    await prisma.monitor.deleteMany({ where: { id: { in: [monitor.id, otherMonitor.id] } } }); await prisma.teacher.deleteMany({ where: { id: { in: [owner.id, other.id] } } }); await prisma.$disconnect();
  }
});
