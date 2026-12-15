import type { FastifyReply, FastifyRequest } from 'fastify';
import { answerChallengeSchema, rankingMonthSchema } from '../models/daily-challenge.model.js';
import { resolveXpWindow } from '../../student-experience/student-xp.js';
import { DailyChallengeService } from '../services/daily-challenge.service.js';

function log(event: string, data: Record<string, unknown> = {}) { console.log(event, { event, ...data }); }

const errors: Record<string, number> = { STUDENT_NOT_FOUND: 404, ENROLLMENT_REQUIRED: 403, CHALLENGE_NOT_FOUND: 404, CHALLENGE_EXPIRED: 422 };

export class DailyChallengeController {
  constructor(private readonly service = new DailyChallengeService()) {}

  private fail(reply: FastifyReply, error: unknown, context: Record<string, unknown>) {
    const code = error instanceof Error ? error.message : 'UNKNOWN_ERROR';
    log('monitor.daily_challenge_http_failed', { ...context, errorCode: code, statusCode: errors[code] ?? 500 });
    return reply.code(errors[code] ?? 500).send({ error: errors[code] ? code : 'INTERNAL_SERVER_ERROR', message: 'Não foi possível processar o desafio diário.' });
  }

  async current(request: FastifyRequest<{ Params: { monitorId: string } }>, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    try { return reply.send({ data: await this.service.getCurrent(request.user.id, request.params.monitorId) }); }
    catch (error) { return this.fail(reply, error, { route: 'current', requestId: request.id, monitorId: request.params.monitorId }); }
  }

  async currentForStudent(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    try { return reply.send({ data: await this.service.getCurrentForStudent(request.user.id) }); }
    catch (error) { return this.fail(reply, error, { route: 'batch-current', requestId: request.id }); }
  }

  async dashboardSummary(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    try { return reply.send({ data: await this.service.getDashboardSummary(request.user.id) }); }
    catch (error) { return this.fail(reply, error, { route: 'dashboard-summary', requestId: request.id }); }
  }

  async answer(request: FastifyRequest<{ Params: { challengeId: string }; Body: unknown }>, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    const parsed = answerChallengeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    try { return reply.send({ data: await this.service.answer(request.user.id, request.params.challengeId, parsed.data) }); }
    catch (error) { return this.fail(reply, error, { route: 'answer', requestId: request.id, challengeId: request.params.challengeId }); }
  }

  async ranking(request: FastifyRequest<{ Params: { monitorId: string }; Querystring: { month?: string; period?: 'week' | 'month' | 'all' } }>, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    const period = request.query.period ?? (request.query.month ? 'month' : 'month');
    if (request.query.month !== undefined && period === 'month' && !rankingMonthSchema.safeParse(request.query.month).success) return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'month deve estar no formato YYYY-MM.' });
    const window = resolveXpWindow(period, request.query.month); // mesma janela do card de experiência
    if (!window) return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'month inválido.' });
    const { start, end } = window;

    try { return reply.send({ data: await this.service.getRanking(request.user.id, request.params.monitorId, start, end, period) }); }
    catch (error) { return this.fail(reply, error, { route: 'ranking', requestId: request.id, monitorId: request.params.monitorId, period }); }
  }
}
