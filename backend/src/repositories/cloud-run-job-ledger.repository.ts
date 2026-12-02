import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import type { CloudRunJobLedger, CloudRunJobRecord } from '../worker/services/document-parser/cloud-run-job-fetch.adapter.js';

/** Durable dispatcher state reuses document_parse_runs; no new schema or migration is required. */
export class PrismaCloudRunJobLedger implements CloudRunJobLedger {
  async claim(record: CloudRunJobRecord, staleBefore: Date) {
    try {
      const created = await prisma.documentParseRun.create({
        data: {
          id: record.id,
          documentId: record.documentId,
          parserName: 'DOCLING',
          parserVersion: 'cloud-run-job-dispatch-v1',
          parserBackend: 'CLOUD_RUN_JOB',
          configurationHash: record.configurationHash,
          contentHash: record.contentHash,
          layoutSchemaVersion: 'cloud-run-job-dispatch-v1',
          idempotencyKey: record.idempotencyKey,
          status: record.status,
          startedAt: record.startedAt,
          updatedAt: record.updatedAt,
          metrics: record.metrics as Prisma.InputJsonValue,
        },
      });
      return { owner: true, record: mapRecord(created) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }

    const existing = await prisma.documentParseRun.findUnique({ where: { idempotencyKey: record.idempotencyKey } });
    if (!existing) throw new Error('Cloud Run Job ledger row disappeared during claim.');
    const metrics = existing.metrics && typeof existing.metrics === 'object' && !Array.isArray(existing.metrics) ? existing.metrics as Record<string, unknown> : {};
    if (existing.status === 'FAILED' || (existing.status === 'SUBMITTING' && metrics.submissionUncertain !== true && existing.startedAt && existing.startedAt < staleBefore)) {
      const claimed = await prisma.documentParseRun.updateMany({
        where: { id: existing.id, status: existing.status, updatedAt: existing.updatedAt },
        data: {
          status: 'SUBMITTING', startedAt: record.startedAt, updatedAt: record.updatedAt,
          finishedAt: null, errorCode: null, errorMessage: null,
          metrics: record.metrics as Prisma.InputJsonValue,
        },
      });
      const reread = await prisma.documentParseRun.findUnique({ where: { id: existing.id } });
      if (!reread) throw new Error('Cloud Run Job ledger row disappeared after claim.');
      return { owner: claimed.count === 1, record: mapRecord(reread) };
    }
    return { owner: false, record: mapRecord(existing) };
  }

  async find(idempotencyKey: string) {
    const row = await prisma.documentParseRun.findUnique({ where: { idempotencyKey } });
    return row ? mapRecord(row) : null;
  }

  async listRunning(limit: number, afterId?: string) {
    const rows = await prisma.documentParseRun.findMany({ where: { parserBackend: 'CLOUD_RUN_JOB', status: 'RUNNING', ...(afterId ? { id: { gt: afterId } } : {}) }, orderBy: { id: 'asc' }, take: Math.min(50, Math.max(1, limit)) });
    return rows.map(mapRecord);
  }

  async listSubmittingUncertain(limit: number, afterId?: string) {
    const rows = await prisma.documentParseRun.findMany({
      where: { parserBackend: 'CLOUD_RUN_JOB', status: 'SUBMITTING', metrics: { path: ['submissionUncertain'], equals: true }, ...(afterId ? { id: { gt: afterId } } : {}) },
      orderBy: { id: 'asc' }, take: Math.min(50, Math.max(1, limit)),
    });
    return rows.map(mapRecord);
  }

  async updateRunning(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>) {
    const result = await prisma.documentParseRun.updateMany({ where: { id, status: 'RUNNING', updatedAt: expectedUpdatedAt }, data: {
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
      ...(patch.finishedAt ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.metrics ? { metrics: patch.metrics as Prisma.InputJsonValue } : {}),
    } });
    return result.count === 1;
  }

  async updateSubmitting(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>) {
    const result = await prisma.documentParseRun.updateMany({ where: { id, status: 'SUBMITTING', updatedAt: expectedUpdatedAt }, data: {
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
      ...(patch.finishedAt ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.metrics ? { metrics: patch.metrics as Prisma.InputJsonValue } : {}),
    } });
    return result.count === 1;
  }

  async update(id: string, patch: Partial<CloudRunJobRecord>) {
    await prisma.documentParseRun.update({
      where: { id },
      data: {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
        ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
        ...(patch.finishedAt ? { finishedAt: patch.finishedAt } : {}),
        ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
        ...(patch.metrics ? { metrics: patch.metrics as Prisma.InputJsonValue } : {}),
      },
    });
  }
}

function mapRecord(row: {
  id: string; documentId: string; contentHash: string; configurationHash: string; idempotencyKey: string;
  status: string; startedAt: Date | null; updatedAt: Date; finishedAt: Date | null; errorCode: string | null;
  metrics: Prisma.JsonValue | null;
}): CloudRunJobRecord {
  const status = row.status === 'RUNNING' || row.status === 'COMPLETED' || row.status === 'FAILED' ? row.status : 'SUBMITTING';
  return {
    id: row.id, documentId: row.documentId, contentHash: row.contentHash,
    configurationHash: row.configurationHash, idempotencyKey: row.idempotencyKey, status,
    startedAt: row.startedAt ?? row.updatedAt, updatedAt: row.updatedAt,
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    metrics: row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics) ? row.metrics as Record<string, unknown> : {},
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'P2002';
}
