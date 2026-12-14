import assert from 'node:assert/strict';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import sharp from 'sharp';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';
import { FakeCourseVideoStorage } from './helpers/fake-course-video-storage.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const monitorId = '33333333-3333-4333-8333-333333333333';
const NO_S3_ENV = {} as Record<string, string>; // nenhuma variável AWS/S3: o fluxo da capa não pode depender delas

function baseCourse(coverKey: string | null) {
  return {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey,
    priceCents: 70000, status: 'DRAFT', updatedAt: new Date('2026-12-14T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5981, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
}

function setup(opts: { role?: string; owner?: boolean; storage?: any } = {}) {
  const course = baseCourse(null);
  const storage = opts.storage ?? new FakeCourseVideoStorage();
  const updates: Array<Record<string, unknown>> = [];
  const db = { videoCourse: {
    async findFirst(args: any) { return opts.owner === false ? null : (args?.where?.id === courseId ? course : null); },
    async update(args: any) { updates.push(args.data); Object.assign(course, args.data); return course; },
  } };
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  const register = Promise.all([
    app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024, files: 1 } }),
    app.register(videoCoursesRoutes, {
      db: db as never, storageEnv: NO_S3_ENV, courseVideoStorage: storage,
      auth: async (request: any) => { request.user = { id: 'teacher-user', role: opts.role ?? 'teacher' }; },
    } as any),
  ]);
  return { app, register, storage, updates, course };
}

function form(bytes: Buffer, mimeType: string, fileName = 'capa.jpg') {
  const boundary = 'cover-boundary';
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]) };
}

const jpeg = (width = 1600, height = 900) => sharp({ create: { width, height, channels: 3, background: '#2e5b37' } }).jpeg().toBuffer();

test('capa: 200 com URL assinada do GCS, objeto privado salvo sob video-courses/<id>/cover/ e sem COVER_REQUIRED', async () => {
  const { app, register, storage, updates } = setup(); await register;
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(await jpeg(), 'image/jpeg') });
    assert.equal(response.statusCode, 200, response.body);
    const data = response.json().data;
    assert.match(data.coverUrl, /^https:\/\/storage\.googleapis\.com\/fake-bucket\/video-courses\/.+\/cover\/.+X-Goog-Signature=/);
    assert.equal(updates.length, 1);
    const key = String(updates[0]!.coverKey);
    assert.match(key, new RegExp(`^video-courses/${courseId}/cover/[0-9a-f-]{36}$`));
    assert.equal(storage.objects.get(key)?.contentType, 'image/jpeg');
    assert.ok(!data.readiness.pending.some((item: { code: string }) => item.code === 'COVER_REQUIRED'));
  } finally { await app.close(); }
});

test('capa: tipo inválido e tamanho acima de 5 MB retornam 400 e nada é gravado', async () => {
  const { app, register, storage, updates } = setup(); await register;
  try {
    const pdf = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(Buffer.from('%PDF-1.4'), 'application/pdf', 'capa.pdf') });
    assert.equal(pdf.statusCode, 400, pdf.body);
    assert.equal(pdf.json().error.code, 'COVER_TYPE_INVALID');
    const big = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(Buffer.alloc(5 * 1024 * 1024 + 1024, 1), 'image/jpeg') });
    assert.equal(big.statusCode, 400, big.body);
    assert.equal(big.json().error.code, 'COVER_TOO_LARGE');
    assert.equal(storage.objects.size, 0);
    assert.equal(updates.length, 0);
  } finally { await app.close(); }
});

test('capa: imagem corrompida ou fora de 16:9 continua retornando 422', async () => {
  const { app, register } = setup(); await register;
  try {
    const square = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(await jpeg(900, 900), 'image/jpeg') });
    assert.equal(square.statusCode, 422); assert.equal(square.json().error.code, 'COVER_ASPECT_RATIO_INVALID');
    const broken = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(Buffer.from('not-an-image'), 'image/png', 'capa.png') });
    assert.equal(broken.statusCode, 422); assert.equal(broken.json().error.code, 'INVALID_COVER_FILE');
  } finally { await app.close(); }
});

test('capa: quem não é professor recebe 403 e professor que não é dono recebe 404 sem gravar nada', async () => {
  const student = setup({ role: 'student' }); await student.register;
  const other = setup({ owner: false }); await other.register;
  try {
    const forbidden = await student.app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(await jpeg(), 'image/jpeg') });
    assert.equal(forbidden.statusCode, 403);
    const notOwner = await other.app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(await jpeg(), 'image/jpeg') });
    assert.equal(notOwner.statusCode, 404);
    assert.equal(student.storage.objects.size + other.storage.objects.size, 0);
  } finally { await student.app.close(); await other.app.close(); }
});

test('capa: sem bucket GCS configurado responde 503 VIDEO_STORAGE_NOT_CONFIGURED e não grava coverKey', async () => {
  const storage = { async uploadBuffer() { throw new Error('COURSE_VIDEO_STORAGE_NOT_CONFIGURED:COURSE_VIDEOS_GCS_BUCKET'); }, async createSignedReadUrl() { throw new Error('x'); } };
  const { app, register, updates } = setup({ storage }); await register;
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/cover`, ...form(await jpeg(), 'image/jpeg') });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error.code, 'VIDEO_STORAGE_NOT_CONFIGURED');
    assert.equal(updates.length, 0);
  } finally { await app.close(); }
});
