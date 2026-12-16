import type { FastifyInstance } from 'fastify';
import { standardPricingPublic } from '../domain/standard-pricing.js';

/** Tabela de preços padrão (somente leitura, pública): a mesma usada por checkout, split, vitrine e painel. */
export async function standardPricingRoutes(app: FastifyInstance) {
  app.get('/standard', async (_request, reply) => reply.header('Cache-Control', 'public, max-age=300').send({ data: standardPricingPublic() }));
}
