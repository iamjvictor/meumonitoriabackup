import assert from 'node:assert/strict';
import test from 'node:test';
import { DOCUMENT_MULTIPART_MAX_BYTES, DOCUMENT_UPLOAD_MAX_BYTES, documentMultipartTooLargeBody } from '../document-upload-limits.js';
import { resolveDirectUploadTicketSecret } from '../direct-upload-ticket-secret.js';
import { DirectUploadService, type DirectUploadDeps } from '../../modules/documents/direct-upload.service.js';

const MB = 1024 * 1024;
const USER = '11111111-1111-4111-8111-111111111111';
const MONITOR = '33333333-3333-4333-8333-333333333333';
const SUBJECT = '44444444-4444-4444-8444-444444444444';
const NEW_SECRET = 'segredo-dedicado-do-ticket-0123456789';
const SERVICE_KEY = 'service-role-key-que-nao-deve-assinar-tickets';

function service(secret: string, sizes = new Map<string, number>()) {
  const deps: DirectUploadDeps = {
    secret, now: () => new Date('2026-12-09T12:00:00Z'),
    storage: {
      async createSignedUploadUrl(path) { return { signedUrl: `https://storage.example.test/upload/sign/${path}`, token: 't' }; },
      async getObject(path) { const size = sizes.get(path); return size === undefined ? null : { size, contentType: 'application/pdf' }; },
      async remove() {},
    },
    repository: {
      async findScope() { return { teacherId: 'teacher-1' }; },
      async createFromStoredObject(input) { return { id: input.documentId, status: 'QUEUED', ...input } as never; },
    },
    enqueue: async () => {},
  };
  return new DirectUploadService(deps);
}

test('413 do caminho legado (multipart) informa o limite de 30 MiB, não o de 50 MiB', () => {
  assert.equal(DOCUMENT_MULTIPART_MAX_BYTES, 30 * MB);
  assert.equal(DOCUMENT_UPLOAD_MAX_BYTES, 50 * MB);
  const body = documentMultipartTooLargeBody();
  assert.equal(body.error, 'DOCUMENT_TOO_LARGE');
  assert.equal(body.maxBytes, 30 * MB);
  assert.match(body.message, /30 MB/);
  assert.match(body.message, /50 MB/);
});

test('segredo do ticket: usa DIRECT_UPLOAD_TICKET_SECRET quando definida, sem aviso', () => {
  const warnings: string[] = [];
  const secret = resolveDirectUploadTicketSecret({ DIRECT_UPLOAD_TICKET_SECRET: NEW_SECRET, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY }, (event) => warnings.push(event));
  assert.equal(secret, NEW_SECRET);
  assert.deepEqual(warnings, []);
});

test('segredo do ticket: sem a variável própria, usa a service_role como fallback com aviso sem o valor', () => {
  const logged: Array<[string, Record<string, unknown>]> = [];
  const secret = resolveDirectUploadTicketSecret({ SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY }, (event, fields) => logged.push([event, fields]));
  assert.equal(secret, SERVICE_KEY);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]![0], 'document.direct_upload_secret_fallback');
  assert.ok(!JSON.stringify(logged).includes(SERVICE_KEY), 'o aviso não pode conter o valor da chave');
});

test('ticket assinado com o segredo próprio é aceito por ele e rejeitado com a service_role', async () => {
  const sizes = new Map<string, number>();
  const issuer = service(resolveDirectUploadTicketSecret({ DIRECT_UPLOAD_TICKET_SECRET: NEW_SECRET, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY }, () => {}), sizes);
  const created = await issuer.createUpload(USER, MONITOR, { subjectId: SUBJECT, tag: 'knowledge', fileName: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 100 } as never);
  sizes.set(created.upload.path, 100);
  const legacyKeySide = service(SERVICE_KEY, sizes);
  await assert.rejects(legacyKeySide.confirmUpload(USER, MONITOR, created.ticket), (e: { code?: string }) => e.code === 'INVALID_UPLOAD_TICKET' || /Upload não reconhecido/.test(String((e as Error).message)));
  const confirmed = await issuer.confirmUpload(USER, MONITOR, created.ticket);
  assert.ok(confirmed);
});

test('DIRECT_UPLOAD_TICKET_SECRET vazia ou só espaços é tratada como ausente; valor curto continua inválido', async () => {
  const { directUploadTicketSecretSchema } = await import('../direct-upload-ticket-secret.js');
  assert.equal(directUploadTicketSecretSchema.parse(''), undefined);
  assert.equal(directUploadTicketSecretSchema.parse('   '), undefined);
  assert.equal(directUploadTicketSecretSchema.parse(undefined), undefined);
  assert.equal(directUploadTicketSecretSchema.parse(NEW_SECRET), NEW_SECRET);
  assert.throws(() => directUploadTicketSecretSchema.parse('curto-demais'));
  const logged: string[] = [];
  const secret = resolveDirectUploadTicketSecret({ DIRECT_UPLOAD_TICKET_SECRET: '   ', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY }, (event) => logged.push(event));
  assert.equal(secret, SERVICE_KEY);
  assert.deepEqual(logged, ['document.direct_upload_secret_fallback']);
});
