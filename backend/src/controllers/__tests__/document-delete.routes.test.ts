import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { createErrorHandler } from '../../core/errors/error-handler.js';
import { DocumentService } from '../../services/document.service.js';
import { DocumentController } from '../document.controller.js';

const monitorId = randomUUID(); const documentId = randomUUID();
type Outcome = Awaited<ReturnType<import('../../repositories/document.repository.js').DocumentRepository['deleteOwned']>>;

async function request(outcome: Outcome, options: { role?: string | null; id?: string; cleanupFails?: boolean } = {}) {
  const calls: unknown[][] = [];
  const repository = {
    async deleteOwned(...args: unknown[]) { calls.push(['delete', ...args]); return outcome; },
    async removeStoredFiles(...args: unknown[]) { calls.push(['files', ...args]); if (options.cleanupFails) throw new Error('storage fora'); },
  };
  const originals = { bucket: 'originais', async deleteGeneration(...args: unknown[]) { calls.push(['original', ...args]); } };
  const controller = new DocumentController(new DocumentService(repository as never, originals));
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  app.delete('/:monitorId/documents/:documentId', { onRequest: async (req) => {
    if (options.role !== null) (req as { user: unknown }).user = { id: 'prof', role: options.role ?? 'teacher' };
  } }, controller.remove.bind(controller) as never);
  const response = await app.inject({ method: 'DELETE', url: `/${monitorId}/documents/${options.id ?? documentId}` });
  await app.close();
  return { response, calls };
}
const deleted: Outcome = { kind: 'DELETED', storagePath: 'p/a.pdf', original: { bucket: 'originais', objectKey: 'k', generation: '7' }, artifactPaths: ['x.png'] };

test('exclui o material do dono e limpa os arquivos', async () => {
  const { response, calls } = await request(deleted);
  assert.equal(response.statusCode, 204);
  assert.deepEqual(calls, [['delete', 'prof', monitorId, documentId], ['files', 'p/a.pdf', ['x.png']], ['original', 'k', '7']]);
});

test('falha ao limpar arquivo não desfaz nem esconde a exclusão', async () => {
  assert.equal((await request(deleted, { cleanupFails: true })).response.statusCode, 204);
});

test('original de outro bucket não é tocado', async () => {
  const { calls } = await request({ ...deleted, original: { bucket: 'outro', objectKey: 'k', generation: '7' } });
  assert.equal(calls.some(([name]) => name === 'original'), false);
});

test('recusas: sem login, aluno, documento de outro dono, id inválido, videoaula e questões com figura', async () => {
  assert.equal((await request(deleted, { role: null })).response.statusCode, 401);
  const student = await request(deleted, { role: 'student' });
  assert.equal(student.response.statusCode, 403); assert.equal(student.calls.length, 0);
  assert.equal((await request({ kind: 'NOT_FOUND' })).response.statusCode, 404);
  const invalid = await request(deleted, { id: 'x' });
  assert.equal(invalid.response.statusCode, 404); assert.equal(invalid.calls.length, 0);
  assert.equal((await request({ kind: 'MANAGED_BY_COURSE' })).response.json().error.code, 'DOCUMENT_MANAGED_BY_COURSE');
  const inUse = await request({ kind: 'IN_USE_BY_QUESTIONS', questionsWithImages: 2 });
  assert.equal(inUse.response.statusCode, 409); assert.match(inUse.response.json().error.message, /2 questões/); assert.equal(inUse.calls.length, 1);
});
