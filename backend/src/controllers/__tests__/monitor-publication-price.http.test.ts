import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { MonitorController } from '../monitor.controller.js';
import { MonitorContentPublicationBlockedError } from '../../repositories/monitor.repository.js';
import type { MonitorService } from '../../services/monitor.service.js';

test('HTTP: cria com preço validado e responde 409 quando falta conteúdo', async (t) => {
  let receivedPrice: number | undefined;
  const controller = new MonitorController({
    async createDraft(_user: string, input: { priceCents?: number }) { receivedPrice = input.priceCents; return { kind: 'CREATED', monitor: { id: 'm', status: 'DRAFT', priceCents: input.priceCents }, materialization: null }; },
    async update() { throw new MonitorContentPublicationBlockedError(); },
  } as unknown as MonitorService);
  const app = Fastify();
  app.addHook('onRequest', async (request) => { request.user = { id: 'user', role: 'teacher' } as typeof request.user; });
  app.post('/monitors', controller.createDraft.bind(controller));
  app.patch('/monitors/:monitorId', controller.update.bind(controller));
  t.after(() => app.close());
  const body = { name: 'Monitor', subjects: [{ name: 'Matemática', topics: [{ name: 'Álgebra' }] }], priceCents: 1000 };
  const create = await app.inject({ method: 'POST', url: '/monitors', payload: body });
  assert.equal(create.statusCode, 201); assert.equal(create.json().data.priceCents, 1000); assert.equal(receivedPrice, 1000);
  const invalid = await app.inject({ method: 'POST', url: '/monitors', payload: { ...body, priceCents: 499 } });
  assert.equal(invalid.statusCode, 400);
  const publish = await app.inject({ method: 'PATCH', url: '/monitors/11111111-1111-4111-8111-111111111111', payload: { status: 'PUBLISHED' } });
  assert.equal(publish.statusCode, 409); assert.equal(publish.json().error, 'MONITOR_CONTENT_INCOMPLETE');
});
