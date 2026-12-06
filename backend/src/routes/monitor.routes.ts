import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../core/errors/app-error.js';
import { MonitorController } from '../controllers/monitor.controller.js';
import { authMiddleware } from '../middleware/auth.middleware.js';
import { MonitorRepository } from '../repositories/monitor.repository.js';
import { MonitorService } from '../services/monitor.service.js';
import { publicTeacherProfileCache } from '../cache/public-teacher-profile.cache.js';
import { moveLeaf } from '../modules/monitor-structure/move-leaf.js';
import { moveParent } from '../modules/monitor-structure/move-parent.js';
import { reorderSiblings } from '../modules/monitor-structure/reorder.js';

export async function monitorRoutes(app: FastifyInstance) {
  const controller = new MonitorController(new MonitorService(new MonitorRepository(), undefined, publicTeacherProfileCache));

  const requireStructureEditor = (request: FastifyRequest<{ Params: { monitorId: string } }>) => {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    if (request.user.role?.toLowerCase() !== 'teacher') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Apenas professores podem reorganizar.' });
    if (!z.string().uuid().safeParse(request.params.monitorId).success) throw new AppError({ code: 'VALIDATION_ERROR', statusCode: 400, publicMessage: 'Monitor inválido.' });
    return request.user.id as string;
  };
  const invalidateStructureCache = async (monitorId: string) => {
    try {
      const slug = await new MonitorRepository().findTeacherPageSlugByMonitorId(monitorId);
      if (slug) await publicTeacherProfileCache.invalidate(slug);
    } catch {
      console.warn('Falha ao invalidar cache da estrutura do monitor');
    }
  };

  app.post<{ Params: { monitorId: string } }>('/:monitorId/structure/reorder', { onRequest: authMiddleware }, async (request) => {
    const userId = requireStructureEditor(request);
    const result = await reorderSiblings(userId, request.params.monitorId, request.body);
    await invalidateStructureCache(request.params.monitorId);
    return { data: result };
  });
  app.post<{ Params: { monitorId: string } }>('/:monitorId/structure/move-leaf', { onRequest: authMiddleware }, async (request) => {
    const userId = requireStructureEditor(request);
    const result = await moveLeaf(userId, request.params.monitorId, request.body);
    await invalidateStructureCache(request.params.monitorId);
    return { data: result };
  });
  app.post<{ Params: { monitorId: string } }>('/:monitorId/structure/move-parent', { onRequest: authMiddleware }, async (request) => {
    const userId = requireStructureEditor(request);
    const result = await moveParent(userId, request.params.monitorId, request.body);
    await invalidateStructureCache(request.params.monitorId);
    return { data: result };
  });

  app.get('/', { onRequest: authMiddleware }, controller.listMine.bind(controller));
  app.get('/question-bank-catalog', { onRequest: authMiddleware }, controller.getQuestionBankCatalog.bind(controller));
  app.get<{ Params: { monitorId: string } }>('/:monitorId', { onRequest: authMiddleware }, controller.getMine.bind(controller));
  app.get<{ Params: { monitorId: string } }>('/:monitorId/question-bank-materialization', { onRequest: authMiddleware }, controller.getQuestionBankMaterialization.bind(controller));
  app.post<{ Params: { monitorId: string } }>('/:monitorId/question-bank-materialization/retry', { onRequest: authMiddleware }, controller.retryQuestionBankMaterialization.bind(controller));
  app.patch<{ Params: { monitorId: string }; Body: { name?: string; description?: string | null } }>('/:monitorId', { onRequest: authMiddleware }, controller.update.bind(controller));
  app.patch<{ Params: { monitorId: string }; Body: { allowPublishWithoutPaymentAccount: boolean } }>('/:monitorId/publication-exception', { onRequest: authMiddleware }, controller.setPublicationException.bind(controller));
  app.post('/', {
    onRequest: authMiddleware,
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, controller.createDraft.bind(controller));

  app.post<{ Params: { monitorId: string }; Body: { name: string } }>('/:monitorId/subjects', { onRequest: authMiddleware }, controller.addSubject.bind(controller));
  app.post<{ Params: { monitorId: string } }>('/:monitorId/subjects/from-draft', { onRequest: authMiddleware }, controller.addSubjectsFromDraft.bind(controller));
  app.delete<{ Params: { monitorId: string; subjectId: string } }>('/:monitorId/subjects/:subjectId', { onRequest: authMiddleware }, controller.deleteSubject.bind(controller));
  app.post<{ Params: { monitorId: string; subjectId: string }; Body: { name: string; definition?: string } }>('/:monitorId/subjects/:subjectId/topics', { onRequest: authMiddleware }, controller.addTopic.bind(controller));
  app.delete<{ Params: { monitorId: string; subjectId: string; topicId: string } }>('/:monitorId/subjects/:subjectId/topics/:topicId', { onRequest: authMiddleware }, controller.deleteTopic.bind(controller));
}
