import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { EmailOutboxCipher, hashEmailRecipient, type EmailPayload } from './outbox-crypto.js';

export type EmailOutboxTransaction = Prisma.TransactionClient;
export type EnqueueEmailInput = { idempotencyKey: string; purpose: string; recipient: string; payload: EmailPayload };

export class EmailOutboxRepository {
  constructor(
    private readonly cipher: EmailOutboxCipher,
    private readonly database: PrismaClient = prisma,
    private readonly environment: 'SANDBOX' | 'PRODUCTION' = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION',
  ) {
    if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') throw new Error('Email outbox environment must be SANDBOX or PRODUCTION');
  }

  async enqueue(tx: EmailOutboxTransaction, input: EnqueueEmailInput) {
    const where = { environment_idempotencyKey: { environment: this.environment, idempotencyKey: input.idempotencyKey } };
    const existing = await tx.emailOutboxMessage.findUnique({ where });
    if (existing) return { id: existing.id, duplicate: true };
    const inserted = await tx.emailOutboxMessage.createMany({ data: [{
        environment: this.environment,
        idempotencyKey: input.idempotencyKey,
        purpose: input.purpose,
        recipientHash: hashEmailRecipient(input.recipient),
        encryptedPayload: this.cipher.encrypt(input.payload),
    }], skipDuplicates: true });
    const result = await tx.emailOutboxMessage.findUnique({ where, select: { id: true } });
    if (!result) throw new Error('Email outbox insert could not be resolved');
    return { id: result.id, duplicate: inserted.count === 0 };
  }

  async enqueueTransaction(input: EnqueueEmailInput) {
    return this.database.$transaction((tx) => this.enqueue(tx, input));
  }

  /**
   * Rede de segurança. minPendingAgeMs > 0 (driver cloudtasks): PENDING só depois desse tempo, porque a tarefa
   * disparada após o commit é o caminho normal; RETRY vencido e PROCESSING com lease expirado entram sempre.
   */
  async listPending(limit = 20, options: { minPendingAgeMs?: number } = {}) {
    const now = new Date();
    const pendingAge = options.minPendingAgeMs && options.minPendingAgeMs > 0 ? { createdAt: { lte: new Date(now.getTime() - options.minPendingAgeMs) } } : {};
    return this.database.emailOutboxMessage.findMany({
      where: { environment: this.environment, OR: [
        { status: 'PENDING', ...pendingAge, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        { status: 'RETRY', nextAttemptAt: { lte: now } },
        { status: 'PROCESSING', leaseUntil: { lt: now } },
      ] },
      orderBy: { createdAt: 'asc' }, take: limit, select: { id: true },
    });
  }

  decryptPayload(encryptedPayload: string) { return this.cipher.decrypt(encryptedPayload); }
}
