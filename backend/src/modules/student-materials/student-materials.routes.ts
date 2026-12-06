import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { compressPdfForStorage } from '../../services/pdf-compression.service.js';
import { AppError } from '../../core/errors/app-error.js';

/** Uses the bucket already configured for monitor documents; no bucket is created here. */
export interface StudentMaterialStorage {
  upload(path: string, bytes: Buffer, options: { contentType: string; upsert: boolean }): Promise<{ error: unknown }>;
  remove(paths: string[]): Promise<{ error: unknown }>;
}
export type StudentMaterialsRoutesOptions = { storage?: StudentMaterialStorage };

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const uuid = z.string().uuid();
const fields = { id: true, title: true, fileName: true, sizeBytes: true, createdAt: true } as const;

function fail(code: string, statusCode: number, publicMessage: string): never {
  throw new AppError({ code, statusCode, publicMessage });
}

/** Teacher-owned study materials per monitor: GET/POST/DELETE /monitors/:monitorId/student-materials. */
export async function studentMaterialsRoutes(app: FastifyInstance, options: StudentMaterialsRoutesOptions = {}) {
  const storage: StudentMaterialStorage = options.storage ?? supabaseAdmin.storage.from('monitor-documents') as unknown as StudentMaterialStorage;

  async function ownedMonitor(userId: string, monitorId: string) {
    if (!uuid.safeParse(monitorId).success) fail('INVALID_MONITOR', 400, 'Monitor inválido.');
    const monitor = await prisma.monitor.findFirst({ where: { id: monitorId, teacher: { userId } }, select: { id: true } });
    if (!monitor) fail('MONITOR_NOT_FOUND', 404, 'Monitor não encontrado.');
  }

  app.get<{ Params: { monitorId: string } }>('/monitors/:monitorId/student-materials', { onRequest: authMiddleware }, async (req) => {
    await ownedMonitor(req.user!.id, req.params.monitorId);
    return { data: await prisma.studentMaterial.findMany({ where: { monitorId: req.params.monitorId }, select: fields, orderBy: { createdAt: 'desc' } }) };
  });

  app.post<{ Params: { monitorId: string } }>('/monitors/:monitorId/student-materials', { onRequest: authMiddleware }, async (req, reply) => {
    await ownedMonitor(req.user!.id, req.params.monitorId);
    const part = await req.file({ limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
    if (!part) fail('MATERIAL_FILE_REQUIRED', 400, 'Selecione um arquivo PDF.');
    if (part.mimetype !== 'application/pdf') fail('INVALID_MATERIAL_TYPE', 400, 'Envie um arquivo PDF.');
    let bytes: Buffer;
    try { bytes = await part.toBuffer(); } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') fail('MATERIAL_FILE_TOO_LARGE', 413, 'O arquivo excede o tamanho máximo permitido.');
      throw error;
    }
    if (part.file.truncated) fail('MATERIAL_FILE_TOO_LARGE', 413, 'O arquivo excede o tamanho máximo permitido.');
    if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES || bytes.subarray(0, 5).toString() !== '%PDF-') fail('INVALID_MATERIAL_FILE', 400, 'O arquivo PDF é inválido.');
    let storedBytes = bytes;
    if (bytes.length > MAX_BYTES) {
      try {
        const compressed = await compressPdfForStorage({
          buffer: bytes, originalName: part.filename, mimeType: part.mimetype,
          targetBytes: MAX_BYTES, saveDiagnostic: false,
        });
        storedBytes = compressed.buffer;
      } catch {
        fail('MATERIAL_COMPRESSION_FAILED', 422, 'Não foi possível reduzir o PDF para 5 MB. Tente enviar um arquivo menor.');
      }
    }
    const filename = part.filename.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 180) || 'material.pdf';
    const titleField = part.fields.title;
    const title = (titleField && !Array.isArray(titleField) && 'value' in titleField && typeof titleField.value === 'string' ? titleField.value : filename.replace(/\.pdf$/i, '')).trim().slice(0, 150) || filename;
    const storagePath = `student-materials/${req.params.monitorId}/${randomUUID()}.pdf`;
    const uploaded = await storage.upload(storagePath, storedBytes, { contentType: 'application/pdf', upsert: false });
    if (uploaded.error) fail('MATERIAL_UPLOAD_FAILED', 502, 'Não foi possível enviar o material.');
    try {
      const material = await prisma.studentMaterial.create({ data: { monitorId: req.params.monitorId, title, fileName: filename, storagePath, sizeBytes: storedBytes.length }, select: fields });
      return reply.code(201).send({ data: material });
    } catch (error) {
      await storage.remove([storagePath]).catch(() => undefined);
      throw error;
    }
  });

  app.delete<{ Params: { monitorId: string; id: string } }>('/monitors/:monitorId/student-materials/:id', { onRequest: authMiddleware }, async (req, reply) => {
    await ownedMonitor(req.user!.id, req.params.monitorId);
    if (!uuid.safeParse(req.params.id).success) fail('MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    const material = await prisma.studentMaterial.findFirst({ where: { id: req.params.id, monitorId: req.params.monitorId }, select: { id: true, storagePath: true } });
    if (!material) fail('MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    const removed = await storage.remove([material.storagePath]);
    if (removed.error) fail('MATERIAL_DELETE_FAILED', 502, 'Não foi possível remover o material.');
    await prisma.studentMaterial.delete({ where: { id: material.id } });
    return reply.code(204).send();
  });
}
