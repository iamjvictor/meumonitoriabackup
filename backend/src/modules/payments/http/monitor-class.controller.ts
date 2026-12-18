import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { MonitorClassRepository } from '../infrastructure/persistence/monitor-class.repository.js';

const productParams = z.object({ monitorId: z.string().uuid().optional(), courseId: z.string().uuid().optional() });
const classParams = productParams.extend({ classId: z.string().uuid() });
function productOf(params: z.infer<typeof productParams>) {
  if (params.courseId) return { courseId: params.courseId };
  if (params.monitorId) return params.monitorId;
  throw invalid();
}
const nameBody = z.object({ name: z.string().trim().min(1).max(80) }).strict();
const emailBody = z.object({ email: z.string().trim().email() }).strict();

export class MonitorClassController {
  constructor(private readonly repository: MonitorClassRepository) {}
  async list(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = productParams.safeParse(request.params);
    if (!params.success) throw invalid();
    const data = await this.repository.list(user.id, productOf(params.data));
    if (!data) throw notFound();
    return reply.send({ data });
  }
  async create(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = productParams.safeParse(request.params); const body = nameBody.safeParse(request.body);
    if (!params.success || !body.success) throw invalid();
    let data;
    try { data = await this.repository.create(user.id, productOf(params.data), body.data.name); }
    catch (error) { if (isUniqueConflict(error)) throw duplicateName(); throw error; }
    if (!data) throw notFound();
    return reply.code(201).send({ data });
  }
  async update(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = classParams.safeParse(request.params); const body = nameBody.safeParse(request.body);
    if (!params.success || !body.success) throw invalid();
    let data;
    try { data = await this.repository.rename(user.id, productOf(params.data), params.data.classId, body.data.name); }
    catch (error) { if (isUniqueConflict(error)) throw duplicateName(); throw error; }
    if (!data) throw notFound();
    return reply.send({ data });
  }
  async archive(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = classParams.safeParse(request.params);
    if (!params.success) throw invalid();
    if (!await this.repository.archive(user.id, productOf(params.data), params.data.classId)) throw notFound();
    return reply.send({ data: { archived: true } });
  }
  async assign(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = classParams.safeParse(request.params); const body = emailBody.safeParse(request.body);
    if (!params.success || !body.success) throw invalid();
    const result = await this.repository.assign(user.id, productOf(params.data), params.data.classId, body.data.email);
    if (result.kind !== 'OK') throw result.kind === 'SEAT_NOT_FOUND' ? seatNotFound() : notFound();
    return reply.send({ data: result.data });
  }
  async remove(request: FastifyRequest, reply: FastifyReply) {
    const user = this.teacher(request); const params = classParams.extend({ email: z.string() }).safeParse(request.params);
    if (!params.success) throw invalid();
    const result = await this.repository.remove(user.id, productOf(params.data), params.data.classId, decodeURIComponent(params.data.email));
    if (result.kind !== 'OK') throw result.kind === 'SEAT_NOT_FOUND' ? seatNotFound() : notFound();
    return reply.send({ data: result.data });
  }
  private teacher(request: FastifyRequest) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de professor obrigatória.' });
    if (request.user.role?.toLowerCase() !== 'teacher') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente professores podem gerenciar turmas.' });
    return request.user;
  }
}
function invalid() { return new AppError({ code: 'VALIDATION_ERROR', statusCode: 422, publicMessage: 'Confira os dados da turma.' }); }
function duplicateName() { return new AppError({ code: 'MONITOR_CLASS_NAME_CONFLICT', statusCode: 409, publicMessage: 'Já existe uma turma com esse nome neste produto.' }); }
function notFound() { return new AppError({ code: 'MONITOR_CLASS_NOT_FOUND', statusCode: 404, publicMessage: 'Produto ou turma não encontrado.' }); }
function seatNotFound() { return new AppError({ code: 'SPONSORED_SEAT_NOT_FOUND', statusCode: 404, publicMessage: 'E-mail sem vaga patrocinada neste produto.' }); }
function isUniqueConflict(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'; }
