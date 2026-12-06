import type { FastifyInstance } from 'fastify';
import { authenticateCloudTask, createGoogleOidcVerifier, TaskAuthError, type OidcTokenVerifier } from '../tasks/oidc-verifier.js';

export const SCHEDULED_NAMES = ['email-outbox', 'payment-webhooks-recovery', 'payment-account-webhooks-sync', 'question-bank-recovery', 'chat-images-cleanup', 'daily-challenge'] as const;
export type ScheduledName = (typeof SCHEDULED_NAMES)[number];
export type ScheduledSummary = { processed: number; skipped: number; failed: number };
export type ScheduledRoutesOptions = {
  baseUrl: string;
  invokerServiceAccount: string;
  audience?: string;
  verify?: OidcTokenVerifier;
  run: (name: ScheduledName) => Promise<ScheduledSummary>;
};

export async function scheduledRoutes(app: FastifyInstance, options: ScheduledRoutesOptions) {
  const verify = options.verify ?? createGoogleOidcVerifier();
  const base = options.baseUrl.replace(/\/+$/, '');
  for (const name of SCHEDULED_NAMES) {
    const path = `/internal/scheduled/${name}`;
    app.post(path, { config: { rateLimit: false } }, async (request, reply) => {
      try {
        await authenticateCloudTask(request.headers.authorization, options.audience ?? `${base}${path}`, options.invokerServiceAccount, verify);
      } catch (error) {
        if (error instanceof TaskAuthError) return reply.code(error.statusCode).send({ error: error.statusCode === 401 ? 'unauthorized' : 'forbidden' });
        throw error;
      }
      try {
        const summary = await options.run(name);
        request.log.info({ event: 'scheduled.completed', name, ...summary });
        return reply.code(200).send(summary);
      } catch (error) {
        request.log.error({ event: 'scheduled.failed', name, errorType: error instanceof Error ? error.name : 'UnknownError' });
        return reply.code(500).send({ status: 'retry' });
      }
    });
  }
}
