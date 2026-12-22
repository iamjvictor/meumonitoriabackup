import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '@prisma/client';
import { INSTITUTION } from './reclassify-iff-physics.js';

// Exportação SOMENTE LEITURA (SET TRANSACTION READ ONLY) das questões de Matemática do IFF para a
// reclassificação pelo programa de 22/12/2026, mais o inventário de matérias do IFF e o estado do
// monitor "Pré-IFF — Cursos Técnicos Integrados" (matéria Matemática, árvore e cópias). Não grava no banco.
//
//   npx tsx src/scripts/export-iff-math.ts --out <export-matematica-iff.json>

export const MATH_SUBJECT = 'Matemática';
export const MONITOR_NAME = 'Pré-IFF — Cursos Técnicos Integrados';

export async function exportIffMath(client: PrismaClient) {
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');

    const bySubject = await tx.questionBankItem.groupBy({
      by: ['subject', 'status'],
      where: { institution: INSTITUTION },
      _count: { _all: true },
    });

    const items = await tx.questionBankItem.findMany({
      where: { institution: INSTITUTION, subject: MATH_SUBJECT },
      orderBy: [{ examYear: 'asc' }, { providerQuestionId: 'asc' }],
      select: {
        id: true, provider: true, providerQuestionId: true, examName: true, examYear: true, status: true,
        subject: true, topic: true, subtopic: true, subsubtopic: true, taxonomyPath: true,
        statementText: true, alternatives: true, correctAnswer: true, imageUrls: true, rawPayload: true,
        contentHash: true, updatedAt: true,
      },
    });

    // Questões de outras matérias do IFF, só para listar possíveis cadastros errados (sem alterar nada).
    const others = await tx.questionBankItem.findMany({
      where: { institution: INSTITUTION, NOT: { subject: MATH_SUBJECT } },
      orderBy: [{ subject: 'asc' }, { examYear: 'asc' }, { providerQuestionId: 'asc' }],
      select: {
        id: true, examYear: true, status: true, subject: true, topic: true, statementText: true,
        alternatives: true, rawPayload: true,
      },
    });

    const monitors = await tx.monitor.findMany({
      where: { name: MONITOR_NAME },
      select: { id: true, subjects: { select: { id: true, name: true } } },
    });
    let monitor: Record<string, unknown> = { found: false, count: monitors.length };
    if (monitors.length === 1) {
      const subject = monitors[0]!.subjects.find((s) => s.name === MATH_SUBJECT) ?? null;
      const topics = subject
        ? await tx.monitorTopic.findMany({
            where: { subjectId: subject.id },
            orderBy: { position: 'asc' },
            select: {
              id: true, name: true, position: true,
              subtopics: { orderBy: { position: 'asc' }, select: { id: true, name: true, position: true } },
            },
          })
        : [];
      const copies = await tx.question.findMany({
        where: { monitorId: monitors[0]!.id, questionBankItemId: { in: items.map((i) => i.id) } },
        select: { id: true, questionBankItemId: true, subjectId: true, topicId: true, subtopicId: true, subsubtopicId: true },
      });
      monitor = {
        found: true,
        monitorId: monitors[0]!.id,
        subjects: monitors[0]!.subjects.map((s) => s.name),
        mathSubjectId: subject?.id ?? null,
        mathTree: topics,
        copiesTotal: copies.length,
        copiesInOtherSubject: copies.filter((c) => c.subjectId !== subject?.id).length,
        copies,
      };
    }

    return {
      subject: MATH_SUBJECT,
      exportedAt: new Date().toISOString(),
      mode: 'read-only',
      total: items.length,
      iffBySubjectStatus: bySubject.map((g) => ({ subject: g.subject, status: g.status, count: g._count._all })),
      items: items.map((i) => ({
        id: i.id,
        provider: i.provider,
        provider_question_id: i.providerQuestionId,
        exam_name: i.examName,
        exam_year: i.examYear,
        status: i.status,
        subject: i.subject,
        topic: i.topic,
        subtopic: i.subtopic,
        subsubtopic: i.subsubtopic,
        taxonomy_path: i.taxonomyPath,
        statement_text: i.statementText,
        alternatives: i.alternatives,
        correct_answer: i.correctAnswer,
        image_urls: i.imageUrls,
        raw_payload: i.rawPayload,
        content_hash: i.contentHash,
        updated_at: i.updatedAt.toISOString(),
      })),
      otherSubjects: others.map((o) => ({
        id: o.id,
        exam_year: o.examYear,
        status: o.status,
        subject: o.subject,
        topic: o.topic,
        numero: (o.rawPayload as { numero?: number } | null)?.numero ?? null,
        statement_text: o.statementText,
        alternatives: o.alternatives,
      })),
      monitor,
    };
  }, { timeout: 120_000, maxWait: 30_000 });
}

async function main() {
  const index = process.argv.indexOf('--out');
  const out = index >= 0 ? process.argv[index + 1] : undefined;
  if (!out) throw new Error('Informe --out <arquivo.json>.');
  const { prisma } = await import('../lib/prisma.js');
  try {
    const data = await exportIffMath(prisma);
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ event: 'iff_math_export', mode: 'read-only', total: data.total, others: data.otherSubjects.length }));
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
