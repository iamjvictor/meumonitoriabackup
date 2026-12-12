import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../../config/env.js';
import { AppError } from '../../../core/errors/app-error.js';
import { prisma } from '../../../lib/prisma.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { MAX_CATALOG_PRICE_CENTS, quoteGrossPricing } from '../domain/gross-pricing.js';
import { loadGrossPricingPolicy } from '../gross-pricing-policy.js';

const cents = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive().max(MAX_CATALOG_PRICE_CENTS));
// Acréscimo anual do combo próprio (curso.comboExtraAnnualCents); 0 = combo pelo preço do curso.
const extraCents = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(MAX_CATALOG_PRICE_CENTS));
const quoteQuery = z.object({
  type: z.enum(['MONITOR', 'COURSE', 'COMBO']),
  priceCents: cents.optional(),
  monitorPriceCents: cents.optional(),
  comboExtraCents: extraCents.optional(),
}).strict().refine((input) => input.type === 'COMBO' || (input.monitorPriceCents === undefined && input.comboExtraCents === undefined));

export async function grossPricingRoutes(app: FastifyInstance, dependencies: {
  auth?: typeof authMiddleware;
  findTeacher?: (userId: string) => Promise<{ teacherPercentage: number | string } | null>;
} = {}) {
  const findTeacher = dependencies.findTeacher ?? (async (userId: string) => {
    const teacher = await prisma.teacher.findUnique({ where: { userId }, select: { teacherPercentage: true } });
    return teacher && { teacherPercentage: teacher.teacherPercentage.toString() };
  });
  app.get('/quote', { onRequest: dependencies.auth ?? authMiddleware }, async (request) => {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    if (!['teacher', 'professor'].includes(request.user.role?.toLowerCase() ?? '')) {
      throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'A cotação está disponível para professores.' });
    }
    const parsed = quoteQuery.safeParse(request.query);
    if (!parsed.success) throw new AppError({ code: 'VALIDATION_ERROR', statusCode: 422, publicMessage: 'Confira o tipo da oferta e os valores em centavos.' });
    const teacher = await findTeacher(request.user.id);
    if (!teacher) throw new AppError({ code: 'TEACHER_NOT_FOUND', statusCode: 404, publicMessage: 'Professor não encontrado.' });
    return { data: quoteGrossPricing({ ...parsed.data, monitorTeacherPercentage: teacher.teacherPercentage }, loadGrossPricingPolicy(env)) };
  });
}
