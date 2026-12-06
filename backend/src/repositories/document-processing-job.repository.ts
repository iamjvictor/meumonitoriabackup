import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { fencedWrite } from '../core/tasks/domain-fence.js';
import { scheduleDocumentStageCheck } from '../worker/services/document-stage-check.service.js';

export const DOCUMENT_PROCESSING_VERSION = 4;

export const DOCUMENT_PROCESSING_OPERATIONS = [
  'EXTRACT_TEXT',
  'NORMALIZE_TEXT',
  'DETECT_BLOCKS',
  'CREATE_RETRIEVAL_CHUNKS',
  'GENERATE_CHUNK_EMBEDDINGS',
  'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
  'MATCH_ANSWER_KEYS',
  'GENERATE_FLASHCARD_CANDIDATES',
  'READY_FOR_REVIEW',
] as const;

export type DocumentProcessingOperation = typeof DOCUMENT_PROCESSING_OPERATIONS[number];

function idempotencyKey(documentId: string, operation: DocumentProcessingOperation) {
  return ['document', documentId, 'version', DOCUMENT_PROCESSING_VERSION, 'operation', operation].join(':');
}

export async function ensureDocumentProcessingJobs(documentId: string) {
  await prisma.monitorDocument.update({
    where: { id: documentId },
    data: { processingVersion: DOCUMENT_PROCESSING_VERSION },
  });

  await prisma.documentProcessingJob.createMany({
    data: DOCUMENT_PROCESSING_OPERATIONS.map((operation) => ({
      documentId,
      operation,
      processingVersion: DOCUMENT_PROCESSING_VERSION,
      idempotencyKey: idempotencyKey(documentId, operation),
      status: 'QUEUED' as const,
    })),
    skipDuplicates: true,
  });
}

export async function findDocumentProcessingStatus(
  userId: string,
  monitorId: string,
  documentId: string,
) {
  return prisma.monitorDocument.findFirst({
    where: {
      id: documentId,
      monitorId,
      monitor: { teacher: { userId } },
    },
    select: {
      id: true,
      monitorId: true,
      subjectId: true,
      tag: true,
      status: true,
      processingVersion: true,
      errorMessage: true,
      createdAt: true,
      updatedAt: true,
      processingJobs: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          operation: true,
          processingVersion: true,
          status: true,
          attempts: true,
          outputSummary: true,
          errorMessage: true,
          startedAt: true,
          finishedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      },
    },
  });
}

export async function startDocumentProcessingJob(
  documentId: string,
  operation: DocumentProcessingOperation,
  inputSnapshot?: Prisma.InputJsonValue,
) {
  const key = idempotencyKey(documentId, operation);
  return fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.documentProcessingJob.upsert({
    where: { idempotencyKey: key },
    create: {
      documentId,
      operation,
      processingVersion: DOCUMENT_PROCESSING_VERSION,
      idempotencyKey: key,
      status: 'PROCESSING',
      attempts: 1,
      inputSnapshot,
      startedAt: new Date(),
    },
    update: {
      status: 'PROCESSING',
      attempts: { increment: 1 },
      inputSnapshot,
      outputSummary: Prisma.JsonNull,
      errorMessage: null,
      startedAt: new Date(),
      finishedAt: null,
    },
  }));
}

export async function updateDocumentProcessingStage(
  documentId: string,
  operation: DocumentProcessingOperation,
  stage: string,
  requestId: string,
  timeoutMs: number,
) {
  const stageStartedAt = new Date().toISOString();
  const job = await fencedWrite(prisma, 'monitor_documents', documentId, async (db) => {
    const existing = await db.documentProcessingJob.findUnique({
      where: { idempotencyKey: idempotencyKey(documentId, operation) },
      select: { inputSnapshot: true },
    });
    const priorSnapshot = existing?.inputSnapshot && typeof existing.inputSnapshot === 'object' && !Array.isArray(existing.inputSnapshot)
      ? existing.inputSnapshot as Prisma.JsonObject
      : {};
    return db.documentProcessingJob.update({
      where: { idempotencyKey: idempotencyKey(documentId, operation) },
      data: { inputSnapshot: {
        ...priorSnapshot,
        currentStage: stage, requestId, stageStartedAt, timeoutMs, stallEventKey: null,
      } },
    });
  });
  // Verificação orientada a evento (TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK=cloudtasks); no-op no modo legado.
  await scheduleDocumentStageCheck({ jobId: job.id, documentId, attempts: job.attempts, stage, timeoutMs, stageStartedAt });
  return job;
}

export async function findDocumentProcessingJobForStageCheck(jobId: string) {
  return prisma.documentProcessingJob.findUnique({
    where: { id: jobId },
    select: { id: true, documentId: true, attempts: true, status: true, inputSnapshot: true },
  });
}

export async function listProcessingJobsForStageWatchdog() {
  return prisma.documentProcessingJob.findMany({
    where: { status: 'PROCESSING' },
    select: { id: true, documentId: true, attempts: true, inputSnapshot: true },
  });
}

export async function claimDocumentProcessingStallEvent(job: { id: string; attempts: number }, key: string) {
  // key = `${jobId}:${attempts}:${stage}`: o claim só vale se o job ainda está NESSA etapa (evita stalled falso após avanço).
  const stage = key.slice(`${job.id}:${job.attempts}:`.length);
  const updated = await prisma.$executeRaw`
    UPDATE document_processing_jobs
    SET input_snapshot = jsonb_set(COALESCE(input_snapshot, '{}'::jsonb), '{stallEventKey}', to_jsonb(${key}::text), true)
    WHERE id = ${job.id}::uuid
      AND status = 'PROCESSING'::"DocumentProcessingJobStatus"
      AND attempts = ${job.attempts}
      AND input_snapshot->>'currentStage' = ${stage}
      AND input_snapshot->>'stallEventKey' IS DISTINCT FROM ${key}
  `;
  return updated === 1;
}

export async function completeDocumentProcessingJob(
  documentId: string,
  operation: DocumentProcessingOperation,
  outputSummary?: Prisma.InputJsonValue,
  status: 'READY' | 'PARTIAL_SUCCESS' = 'READY',
) {
  return fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.documentProcessingJob.update({
    where: { idempotencyKey: idempotencyKey(documentId, operation) },
    data: { status, outputSummary, errorMessage: null, finishedAt: new Date() },
  }));
}

export async function failDocumentProcessingJob(
  documentId: string,
  operation: DocumentProcessingOperation,
  error: unknown,
  outputSummary?: Prisma.InputJsonValue,
) {
  const message = error instanceof Error ? error.message : String(error);
  return prisma.documentProcessingJob.update({
    where: { idempotencyKey: idempotencyKey(documentId, operation) },
    data: { status: 'FAILED', errorMessage: message.slice(0, 2000), outputSummary, finishedAt: new Date() },
  });
}

export async function skipDocumentProcessingJob(
  documentId: string,
  operation: DocumentProcessingOperation,
  outputSummary?: Prisma.InputJsonValue,
) {
  return prisma.documentProcessingJob.update({
    where: { idempotencyKey: idempotencyKey(documentId, operation) },
    data: { status: 'SKIPPED', outputSummary, finishedAt: new Date() },
  });
}
