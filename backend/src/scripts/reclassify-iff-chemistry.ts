import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  INSTITUTION,
  hashFor,
  planDigest,
  sameClassification,
  type Classification,
  type Plan,
  type PlanChange,
} from './reclassify-iff-physics.js';

// Reclassificação de Química do IFF (plano-aplicacao.json):
// - Padrão: prévia em transação READ ONLY (question_bank_items + monitor "Pré-IFF — Cursos Técnicos Integrados").
// - --apply: grava snapshot antes e aplica banco + árvore/cópias do monitor numa única transação com trava otimista,
//   recálculo do content_hash, criação do tópico Química (e áreas/itens) se não existir, e vínculo único principal
//   em question_topics por cópia; reexecução idempotente.
// - --rollback <snapshot.json>: restaura banco, cópias, vínculos e remove nós criados se não ganharam referências.
//
//   npx tsx src/scripts/reclassify-iff-chemistry.ts --plan <plano-aplicacao.json> [--out <pasta>] [--apply]
//   npx tsx src/scripts/reclassify-iff-chemistry.ts --rollback <snapshot.json>

export const SUBJECT_NAME = 'Ciências Naturais';
export const CHEMISTRY_TOPIC = 'Química';
export const MONITOR_NAME = 'Pré-IFF — Cursos Técnicos Integrados';

type BankRow = Classification & {
  id: string;
  provider: string;
  providerQuestionId: string;
  institution: string | null;
  statementText: string;
  alternatives: unknown;
  correctAnswer: string;
  contentHash: string;
  updatedAt: Date;
};

type CopyRow = {
  id: string;
  questionBankItemId: string | null;
  monitorId: string;
  subjectId: string;
  topicId: string | null;
  subtopicId: string | null;
  subsubtopicId: string | null;
  textHash: string;
  updatedAt: Date;
};

type TopicLinkRow = {
  questionId: string;
  topicId: string;
  isPrimary: boolean;
  createdAt: Date;
};

export type CreatedMonitorNode = {
  level: 0 | 1 | 2;
  id: string;
  parentId: string;
  name: string;
  position: number;
};

export type SnapshotBankRow = Classification & {
  id: string;
  contentHash: string;
  updatedAtBefore: string;
  appliedContentHash: string;
  applied: Classification;
};

export type SnapshotCopyRow = {
  id: string;
  questionBankItemId: string;
  monitorId: string;
  subjectId: string;
  before: { topicId: string | null; subtopicId: string | null; subsubtopicId: string | null };
  beforeLinks: Array<{ questionId: string; topicId: string; isPrimary: boolean; createdAt: string }>;
  applied: { topicId: string; subtopicId: string; subsubtopicId: string };
};

export type ChemistrySnapshot = {
  planSha256: string;
  source: string;
  createdAt: string;
  monitorId: string | null;
  subjectId: string | null;
  rows: SnapshotBankRow[];
  copies: SnapshotCopyRow[];
  createdNodes: CreatedMonitorNode[];
};

export type Options = {
  monitorName?: string;
  subjectName?: string;
  expectedTopic?: string;
  requireMonitor?: boolean;
};

export type BankPreviewItem = {
  id: string;
  action: 'apply' | 'already-applied' | 'blocked';
  reason?: string;
  row?: BankRow;
  change: PlanChange;
};

export type CopyPreviewItem = {
  copyId: string;
  questionBankItemId: string;
  action: 'align' | 'already-aligned' | 'blocked';
  reason?: string;
  copy: CopyRow;
  beforeLinks: TopicLinkRow[];
  targetIds?: { topicId: string; subtopicId: string; subsubtopicId: string };
};

export type ChemistryPreview = {
  items: BankPreviewItem[];
  monitor: {
    found: boolean;
    monitorId: string | null;
    subjectId: string | null;
    blockedReason?: string;
    copiesTotal: number;
    copiesToAlign: number;
    copiesAlreadyAligned: number;
    missingCopyBankIds: string[];
    nodesToCreate: CreatedMonitorNode[];
    copyItems: CopyPreviewItem[];
  };
};

const bankSelect = {
  id: true,
  provider: true,
  providerQuestionId: true,
  institution: true,
  subject: true,
  topic: true,
  subtopic: true,
  subsubtopic: true,
  taxonomyPath: true,
  statementText: true,
  alternatives: true,
  correctAnswer: true,
  contentHash: true,
  updatedAt: true,
} as const;

const copySelect = {
  id: true,
  questionBankItemId: true,
  monitorId: true,
  subjectId: true,
  topicId: true,
  subtopicId: true,
  subsubtopicId: true,
  textHash: true,
  updatedAt: true,
} as const;

const TREE_META = [
  { table: 'monitor_topics', parentCol: 'subject_id' },
  { table: 'monitor_subtopics', parentCol: 'monitor_topic_id' },
  { table: 'monitor_subsubtopics', parentCol: 'monitor_subtopic_id' },
] as const;

function validateProposed(change: PlanChange, subjectName: string, expectedTopic: string): string | null {
  const p = change.proposed;
  if (p.subject !== subjectName) return `matéria proposta inválida (${p.subject})`;
  if (p.topic !== expectedTopic) return `tópico proposto inválido (${p.topic})`;
  if (!p.subtopic || !p.subsubtopic) return 'área ou item ausente na proposta';
  const expectedPath = [subjectName, expectedTopic, p.subtopic, p.subsubtopic];
  if (JSON.stringify(p.taxonomyPath) !== JSON.stringify(expectedPath)) {
    return 'taxonomyPath não corresponde a [matéria, tópico, área, item]';
  }
  return null;
}

export async function previewChemistryPlan(
  client: PrismaClient,
  plan: Plan,
  options: Options = {},
): Promise<ChemistryPreview> {
  if (planDigest(plan.changes) !== plan.sha256) {
    throw new Error('Plano alterado: o sha256 não confere.');
  }
  const ids = plan.changes.map((change) => change.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error('Plano com questão repetida.');
  }

  const monitorName = options.monitorName ?? MONITOR_NAME;
  const subjectName = options.subjectName ?? SUBJECT_NAME;
  const expectedTopic = options.expectedTopic ?? CHEMISTRY_TOPIC;
  const requireMonitor = options.requireMonitor ?? true;

  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');

    const rows = (await tx.questionBankItem.findMany({
      where: { id: { in: ids } },
      select: bankSelect,
    })) as BankRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));

    const items: BankPreviewItem[] = plan.changes.map((change): BankPreviewItem => {
      const propErr = validateProposed(change, subjectName, expectedTopic);
      if (propErr) return { id: change.id, action: 'blocked', reason: propErr, change };
      const row = byId.get(change.id);
      if (!row) return { id: change.id, action: 'blocked', reason: 'questão não encontrada', change };
      if (row.institution !== INSTITUTION) {
        return { id: change.id, action: 'blocked', reason: 'questão não é do IFF', row, change };
      }
      if (row.topic === 'Física') {
        return { id: change.id, action: 'blocked', reason: 'questão protegida de Física aplicada', row, change };
      }
      if (sameClassification(row, change.proposed)) {
        return row.contentHash === hashFor(row, change.proposed)
          ? { id: change.id, action: 'already-applied', row, change }
          : { id: change.id, action: 'blocked', reason: 'classificação aplicada com hash divergente', row, change };
      }
      const expected = change.expected;
      if (
        row.subject !== expected.subject ||
        row.topic !== expected.topic ||
        row.subtopic !== expected.subtopic ||
        row.subsubtopic !== expected.subsubtopic
      ) {
        return { id: change.id, action: 'blocked', reason: 'classificação atual difere da exportada', row, change };
      }
      if (expected.contentHash && row.contentHash !== expected.contentHash) {
        return { id: change.id, action: 'blocked', reason: 'conteúdo mudou desde a exportação', row, change };
      }
      if (row.contentHash !== hashFor(row, row)) {
        return {
          id: change.id,
          action: 'blocked',
          reason: 'content_hash atual não segue a fórmula; não recalculo',
          row,
          change,
        };
      }
      return { id: change.id, action: 'apply', row, change };
    });

    const monitors = await tx.monitor.findMany({
      where: { name: monitorName },
      select: {
        id: true,
        subjects: { where: { name: subjectName }, select: { id: true, name: true } },
      },
    });

    if (monitors.length !== 1 || monitors[0]!.subjects.length !== 1) {
      const blockedReason = requireMonitor
        ? `monitor "${monitorName}" com matéria "${subjectName}" não encontrado ou duplicado`
        : undefined;
      return {
        items,
        monitor: {
          found: false,
          monitorId: null,
          subjectId: null,
          blockedReason,
          copiesTotal: 0,
          copiesToAlign: 0,
          copiesAlreadyAligned: 0,
          missingCopyBankIds: ids,
          nodesToCreate: [],
          copyItems: [],
        },
      };
    }

    const monitorId = monitors[0]!.id;
    const subjectId = monitors[0]!.subjects[0]!.id;

    const existingTopics = await tx.monitorTopic.findMany({
      where: { subjectId },
      select: { id: true, name: true, position: true },
    });
    const topicIds = existingTopics.map((t) => t.id);
    const existingSubtopics = topicIds.length
      ? await tx.monitorSubtopic.findMany({
          where: { monitorTopicId: { in: topicIds } },
          select: { id: true, monitorTopicId: true, name: true, position: true },
        })
      : [];
    const subtopicIds = existingSubtopics.map((s) => s.id);
    const existingSubsubtopics = subtopicIds.length
      ? await tx.monitorSubsubtopic.findMany({
          where: { monitorSubtopicId: { in: subtopicIds } },
          select: { id: true, monitorSubtopicId: true, name: true, position: true },
        })
      : [];

    const nodesToCreate: CreatedMonitorNode[] = [];
    const resolvedNodes = new Map<string, string>();
    const maxPosByParent = new Map<string, number>();

    maxPosByParent.set(subjectId, Math.max(-1, ...existingTopics.map((t) => t.position)));
    for (const t of existingTopics) {
      resolvedNodes.set(`0:${subjectId}:${t.name}`, t.id);
      const subs = existingSubtopics.filter((s) => s.monitorTopicId === t.id);
      maxPosByParent.set(t.id, Math.max(-1, ...subs.map((s) => s.position)));
    }
    for (const s of existingSubtopics) {
      resolvedNodes.set(`1:${s.monitorTopicId}:${s.name}`, s.id);
      const leaves = existingSubsubtopics.filter((l) => l.monitorSubtopicId === s.id);
      maxPosByParent.set(s.id, Math.max(-1, ...leaves.map((l) => l.position)));
    }
    for (const l of existingSubsubtopics) {
      resolvedNodes.set(`2:${l.monitorSubtopicId}:${l.name}`, l.id);
    }

    function planNode(level: 0 | 1 | 2, parentId: string, name: string): string {
      const key = `${level}:${parentId}:${name}`;
      const existing = resolvedNodes.get(key);
      if (existing) return existing;
      const nextPos = (maxPosByParent.get(parentId) ?? -1) + 1;
      maxPosByParent.set(parentId, nextPos);
      const id = randomUUID();
      resolvedNodes.set(key, id);
      nodesToCreate.push({ level, id, parentId, name, position: nextPos });
      return id;
    }

    const copies = (await tx.question.findMany({
      where: { monitorId, questionBankItemId: { in: ids } },
      select: copySelect,
      orderBy: { id: 'asc' },
    })) as CopyRow[];

    const copyIds = copies.map((c) => c.id);
    const links = copyIds.length
      ? ((await tx.questionTopic.findMany({
          where: { questionId: { in: copyIds } },
          orderBy: [{ questionId: 'asc' }, { topicId: 'asc' }],
        })) as TopicLinkRow[])
      : [];

    const copiesByBankId = new Map<string, CopyRow[]>();
    for (const copy of copies) {
      if (!copy.questionBankItemId) continue;
      const list = copiesByBankId.get(copy.questionBankItemId) ?? [];
      list.push(copy);
      copiesByBankId.set(copy.questionBankItemId, list);
    }

    const seenTextHashes = new Set<string>();
    const copyItems: CopyPreviewItem[] = [];

    for (const change of plan.changes) {
      const bankCopies = copiesByBankId.get(change.id) ?? [];
      if (bankCopies.length === 0) continue;
      if (bankCopies.length > 1) {
        for (const copy of bankCopies) {
          copyItems.push({
            copyId: copy.id,
            questionBankItemId: change.id,
            action: 'blocked',
            reason: 'cópia duplicada no monitor para a mesma questão do banco',
            copy,
            beforeLinks: links.filter((l) => l.questionId === copy.id),
          });
        }
        continue;
      }
      const copy = bankCopies[0]!;
      const copyLinks = links.filter((l) => l.questionId === copy.id);
      if (copy.subjectId !== subjectId) {
        copyItems.push({
          copyId: copy.id,
          questionBankItemId: change.id,
          action: 'blocked',
          reason: 'cópia no monitor pertence a outra matéria',
          copy,
          beforeLinks: copyLinks,
        });
        continue;
      }
      if (seenTextHashes.has(copy.textHash)) {
        copyItems.push({
          copyId: copy.id,
          questionBankItemId: change.id,
          action: 'blocked',
          reason: 'colisão de text_hash entre cópias do mesmo tópico no monitor',
          copy,
          beforeLinks: copyLinks,
        });
        continue;
      }
      seenTextHashes.add(copy.textHash);

      const topicId = planNode(0, subjectId, change.proposed.topic);
      const subtopicId = planNode(1, topicId, change.proposed.subtopic);
      const subsubtopicId = planNode(2, subtopicId, change.proposed.subsubtopic);

      const primaryLinks = copyLinks.filter((l) => l.isPrimary);
      const alreadyAligned =
        copy.topicId === topicId &&
        copy.subtopicId === subtopicId &&
        copy.subsubtopicId === subsubtopicId &&
        primaryLinks.length === 1 &&
        primaryLinks[0]!.topicId === topicId;

      copyItems.push({
        copyId: copy.id,
        questionBankItemId: change.id,
        action: alreadyAligned ? 'already-aligned' : 'align',
        copy,
        beforeLinks: copyLinks,
        targetIds: { topicId, subtopicId, subsubtopicId },
      });
    }

    const missingCopyBankIds = ids.filter((id) => !(copiesByBankId.get(id)?.length));
    const blockedCopy = copyItems.find((c) => c.action === 'blocked');

    return {
      items,
      monitor: {
        found: true,
        monitorId,
        subjectId,
        blockedReason: blockedCopy ? `${blockedCopy.copyId} (${blockedCopy.reason})` : undefined,
        copiesTotal: copies.length,
        copiesToAlign: copyItems.filter((c) => c.action === 'align').length,
        copiesAlreadyAligned: copyItems.filter((c) => c.action === 'already-aligned').length,
        missingCopyBankIds,
        nodesToCreate,
        copyItems,
      },
    };
  });
}

/**
 * Trava as questões do banco que seguem como na prévia. `question_bank_items.updated_at` guarda
 * microssegundos e o Date do JS só milissegundos, então a igualdade direta falha em linhas gravadas
 * pelo banco. Compara pelo milissegundo lido na prévia e trava com FOR UPDATE.
 */
export async function lockBankRowsUnchanged(tx: Prisma.TransactionClient, rows: { id: string; updatedAt: Date }[]) {
  if (!rows.length) return;
  const ids = rows.map((r) => r.id);
  const stamps = rows.map((r) => r.updatedAt.toISOString());
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT q.id::text AS id
    FROM question_bank_items q
    JOIN unnest(${ids}::uuid[], ${stamps}::timestamptz[]) AS t(id, ts) ON q.id = t.id
    WHERE q.updated_at >= t.ts AND q.updated_at < t.ts + interval '1 millisecond'
    FOR UPDATE OF q`;
  const ok = new Set(locked.map((r) => r.id));
  const changed = ids.filter((id) => !ok.has(id));
  if (changed.length) throw new Error(`Questão ${changed[0]} mudou depois da prévia; nada foi aplicado.`);
}

export async function applyChemistryPlan(
  client: PrismaClient,
  plan: Plan,
  outDir: string,
  options: Options = {},
) {
  const preview = await previewChemistryPlan(client, plan, options);
  const blockedBank = preview.items.filter((item) => item.action === 'blocked');
  if (blockedBank.length) {
    throw new Error(
      `${blockedBank.length} questões bloqueadas: ${blockedBank.map((item) => `${item.id} (${item.reason})`).join('; ')}`,
    );
  }
  if (preview.monitor.blockedReason) {
    throw new Error(`Monitor bloqueado: ${preview.monitor.blockedReason}`);
  }

  const pendingBank = preview.items.filter((item) => item.action === 'apply');
  const pendingCopies = preview.monitor.copyItems.filter((item) => item.action === 'align');
  const nodesToCreate = preview.monitor.nodesToCreate;

  if (!pendingBank.length && !pendingCopies.length && !nodesToCreate.length) {
    return {
      applied: 0,
      alreadyApplied: preview.items.length,
      copiesAligned: 0,
      copiesAlreadyAligned: preview.monitor.copiesAlreadyAligned,
      nodesCreated: 0,
      snapshotPath: null as string | null,
    };
  }

  const snapshot: ChemistrySnapshot = {
    planSha256: plan.sha256,
    source: plan.source,
    createdAt: new Date().toISOString(),
    monitorId: preview.monitor.monitorId,
    subjectId: preview.monitor.subjectId,
    rows: pendingBank.map(({ row, change }) => ({
      id: row!.id,
      subject: row!.subject,
      topic: row!.topic,
      subtopic: row!.subtopic,
      subsubtopic: row!.subsubtopic,
      taxonomyPath: row!.taxonomyPath,
      contentHash: row!.contentHash,
      updatedAtBefore: row!.updatedAt.toISOString(),
      appliedContentHash: hashFor(row!, change.proposed),
      applied: change.proposed,
    })),
    copies: pendingCopies.map((item) => ({
      id: item.copy.id,
      questionBankItemId: item.questionBankItemId,
      monitorId: item.copy.monitorId,
      subjectId: item.copy.subjectId,
      before: {
        topicId: item.copy.topicId,
        subtopicId: item.copy.subtopicId,
        subsubtopicId: item.copy.subsubtopicId,
      },
      beforeLinks: item.beforeLinks.map((l) => ({
        questionId: l.questionId,
        topicId: l.topicId,
        isPrimary: l.isPrimary,
        createdAt: l.createdAt.toISOString(),
      })),
      applied: item.targetIds!,
    })),
    createdNodes: nodesToCreate,
  };

  const snapshotPath = resolve(
    outDir,
    `snapshot-antes-iff-quimica-${snapshot.createdAt.replaceAll(':', '-')}.json`,
  );
  await atomicWrite(snapshotPath, JSON.stringify(snapshot, null, 2));

  try {
    await client.$transaction(
      async (tx) => {
        if (preview.monitor.subjectId) {
          await tx.$queryRawUnsafe(
            'SELECT id FROM monitor_subjects WHERE id = $1::uuid FOR UPDATE',
            preview.monitor.subjectId,
          );
        }

        const now = new Date();
        for (const node of nodesToCreate) {
          if (node.level === 0) {
            await tx.monitorTopic.create({
              data: { id: node.id, subjectId: node.parentId, name: node.name, position: node.position, updatedAt: now },
            });
          } else if (node.level === 1) {
            await tx.monitorSubtopic.create({
              data: {
                id: node.id,
                monitorTopicId: node.parentId,
                name: node.name,
                position: node.position,
                updatedAt: now,
              },
            });
          } else {
            await tx.monitorSubsubtopic.create({
              data: {
                id: node.id,
                monitorSubtopicId: node.parentId,
                name: node.name,
                position: node.position,
                updatedAt: now,
              },
            });
          }
        }

        await lockBankRowsUnchanged(tx, pendingBank.map(({ row }) => ({ id: row!.id, updatedAt: row!.updatedAt })));
        for (const { row, change } of pendingBank) {
          const result = await tx.questionBankItem.updateMany({
            where: {
              id: row!.id,
              institution: INSTITUTION,
              subject: row!.subject,
              topic: row!.topic,
              subtopic: row!.subtopic,
              subsubtopic: row!.subsubtopic,
              contentHash: row!.contentHash,
            },
            data: {
              subject: change.proposed.subject,
              topic: change.proposed.topic,
              subtopic: change.proposed.subtopic,
              subsubtopic: change.proposed.subsubtopic,
              taxonomyPath: change.proposed.taxonomyPath,
              contentHash: hashFor(row!, change.proposed),
              updatedAt: now,
            },
          });
          if (result.count !== 1) {
            throw new Error(`Questão ${row!.id} mudou depois da prévia; nada foi aplicado.`);
          }
        }

        for (const item of pendingCopies) {
          const target = item.targetIds!;
          const result = await tx.question.updateMany({
            where: {
              id: item.copy.id,
              monitorId: item.copy.monitorId,
              subjectId: item.copy.subjectId,
              topicId: item.copy.topicId,
              subtopicId: item.copy.subtopicId,
              subsubtopicId: item.copy.subsubtopicId,
              updatedAt: item.copy.updatedAt,
            },
            data: {
              topicId: target.topicId,
              subtopicId: target.subtopicId,
              subsubtopicId: target.subsubtopicId,
              updatedAt: now,
            },
          });
          if (result.count !== 1) {
            throw new Error(`Cópia ${item.copy.id} mudou no monitor depois da prévia; nada foi aplicado.`);
          }

          await tx.questionTopic.updateMany({
            where: {
              questionId: item.copy.id,
              isPrimary: true,
              topicId: { not: target.topicId },
            },
            data: { isPrimary: false },
          });
          await tx.questionTopic.upsert({
            where: {
              questionId_topicId: {
                questionId: item.copy.id,
                topicId: target.topicId,
              },
            },
            create: {
              questionId: item.copy.id,
              topicId: target.topicId,
              isPrimary: true,
            },
            update: {
              isPrimary: true,
            },
          });
        }
      },
      { timeout: 600_000, maxWait: 30_000 },
    );
  } catch (error) {
    await unlink(snapshotPath).catch(() => undefined);
    throw error;
  }

  const verify = await previewChemistryPlan(client, plan, options);
  const notApplied = verify.items.filter((item) => item.action !== 'already-applied');
  if (notApplied.length || verify.monitor.copiesToAlign !== 0 || verify.monitor.blockedReason) {
    throw new Error('Pós-verificação falhou após aplicar o plano de Química.');
  }

  return {
    applied: pendingBank.length,
    alreadyApplied: preview.items.length - pendingBank.length,
    copiesAligned: pendingCopies.length,
    copiesAlreadyAligned: preview.monitor.copiesAlreadyAligned,
    nodesCreated: nodesToCreate.length,
    snapshotPath,
  };
}

export async function rollbackChemistrySnapshot(client: PrismaClient, snapshot: ChemistrySnapshot) {
  const bankIds = snapshot.rows.map((row) => row.id);
  const copyIds = snapshot.copies.map((copy) => copy.id);
  const nodeIds = snapshot.createdNodes.map((node) => node.id);

  const currentBank = bankIds.length
    ? ((await client.questionBankItem.findMany({ where: { id: { in: bankIds } }, select: bankSelect })) as BankRow[])
    : [];
  const bankById = new Map(currentBank.map((row) => [row.id, row]));

  const currentCopies = copyIds.length
    ? ((await client.question.findMany({ where: { id: { in: copyIds } }, select: copySelect })) as CopyRow[])
    : [];
  const copyById = new Map(currentCopies.map((copy) => [copy.id, copy]));

  const currentLinks = copyIds.length
    ? ((await client.questionTopic.findMany({
        where: { questionId: { in: copyIds } },
        orderBy: [{ questionId: 'asc' }, { topicId: 'asc' }],
      })) as TopicLinkRow[])
    : [];

  const restoreBank: SnapshotBankRow[] = [];
  let alreadyRestoredBank = 0;
  for (const saved of snapshot.rows) {
    const row = bankById.get(saved.id);
    if (!row) throw new Error(`Questão ${saved.id} não existe mais.`);
    if (sameClassification(row, saved) && row.contentHash === saved.contentHash) {
      alreadyRestoredBank += 1;
      continue;
    }
    if (!sameClassification(row, saved.applied) || row.contentHash !== saved.appliedContentHash) {
      throw new Error(`Questão ${saved.id} mudou depois da aplicação; rollback cancelado sem alterar nada.`);
    }
    restoreBank.push(saved);
  }

  const restoreCopies: SnapshotCopyRow[] = [];
  let alreadyRestoredCopies = 0;
  for (const savedCopy of snapshot.copies) {
    const copy = copyById.get(savedCopy.id);
    if (!copy) throw new Error(`Cópia ${savedCopy.id} não existe mais no monitor.`);
    const links = currentLinks.filter((l) => l.questionId === savedCopy.id);
    const matchesBefore =
      copy.topicId === savedCopy.before.topicId &&
      copy.subtopicId === savedCopy.before.subtopicId &&
      copy.subsubtopicId === savedCopy.before.subsubtopicId &&
      sameLinks(links, savedCopy.beforeLinks);
    if (matchesBefore) {
      alreadyRestoredCopies += 1;
      continue;
    }
    const primaryLinks = links.filter((l) => l.isPrimary);
    const matchesApplied =
      copy.topicId === savedCopy.applied.topicId &&
      copy.subtopicId === savedCopy.applied.subtopicId &&
      copy.subsubtopicId === savedCopy.applied.subsubtopicId &&
      primaryLinks.length === 1 &&
      primaryLinks[0]!.topicId === savedCopy.applied.topicId;
    if (!matchesApplied) {
      throw new Error(`Cópia ${savedCopy.id} mudou no monitor depois da aplicação; rollback cancelado sem alterar nada.`);
    }
    restoreCopies.push(savedCopy);
  }

  const existingCreatedNodes = nodeIds.length
    ? await client.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text AS id FROM monitor_topics WHERE id = ANY($1::uuid[])
         UNION ALL
         SELECT id::text AS id FROM monitor_subtopics WHERE id = ANY($1::uuid[])
         UNION ALL
         SELECT id::text AS id FROM monitor_subsubtopics WHERE id = ANY($1::uuid[])`,
        nodeIds,
      )
    : [];
  const existingNodeSet = new Set(existingCreatedNodes.map((n) => n.id));

  if (restoreBank.length === 0 && restoreCopies.length === 0 && existingNodeSet.size === 0) {
    return {
      restored: 0,
      alreadyRestored: alreadyRestoredBank,
      copiesRestored: 0,
      nodesRemoved: 0,
    };
  }

  let nodesRemoved = 0;
  await client.$transaction(
    async (tx) => {
      const now = new Date();
      for (const saved of restoreBank) {
        const result = await tx.questionBankItem.updateMany({
          where: {
            id: saved.id,
            subject: saved.applied.subject,
            topic: saved.applied.topic,
            subtopic: saved.applied.subtopic,
            subsubtopic: saved.applied.subsubtopic,
            contentHash: saved.appliedContentHash,
          },
          data: {
            subject: saved.subject,
            topic: saved.topic,
            subtopic: saved.subtopic,
            subsubtopic: saved.subsubtopic,
            taxonomyPath: saved.taxonomyPath as Prisma.InputJsonValue,
            contentHash: saved.contentHash,
            updatedAt: now,
          },
        });
        if (result.count !== 1) {
          throw new Error(`Questão ${saved.id} mudou durante o rollback; nada foi restaurado.`);
        }
      }

      for (const savedCopy of restoreCopies) {
        const result = await tx.question.updateMany({
          where: {
            id: savedCopy.id,
            topicId: savedCopy.applied.topicId,
            subtopicId: savedCopy.applied.subtopicId,
            subsubtopicId: savedCopy.applied.subsubtopicId,
          },
          data: {
            topicId: savedCopy.before.topicId,
            subtopicId: savedCopy.before.subtopicId,
            subsubtopicId: savedCopy.before.subsubtopicId,
            updatedAt: now,
          },
        });
        if (result.count !== 1) {
          throw new Error(`Cópia ${savedCopy.id} mudou durante o rollback; nada foi restaurado.`);
        }

        await tx.questionTopic.deleteMany({ where: { questionId: savedCopy.id } });
        if (savedCopy.beforeLinks.length) {
          await tx.questionTopic.createMany({
            data: savedCopy.beforeLinks.map((link) => ({
              questionId: link.questionId,
              topicId: link.topicId,
              isPrimary: link.isPrimary,
              createdAt: new Date(link.createdAt),
            })),
          });
        }
      }

      for (const node of [...snapshot.createdNodes].reverse()) {
        if (!existingNodeSet.has(node.id)) continue;
        await removeCreatedNodeSafely(tx, node);
        nodesRemoved += 1;
      }
    },
    { timeout: 600_000, maxWait: 30_000 },
  );

  return {
    restored: restoreBank.length,
    alreadyRestored: alreadyRestoredBank,
    copiesRestored: restoreCopies.length,
    nodesRemoved,
  };
}

function sameLinks(
  actual: TopicLinkRow[],
  expected: Array<{ questionId: string; topicId: string; isPrimary: boolean }>,
) {
  if (actual.length !== expected.length) return false;
  const normA = actual.map((l) => `${l.questionId}:${l.topicId}:${l.isPrimary}`).sort();
  const normB = expected.map((l) => `${l.questionId}:${l.topicId}:${l.isPrimary}`).sort();
  return JSON.stringify(normA) === JSON.stringify(normB);
}

async function removeCreatedNodeSafely(tx: Prisma.TransactionClient, node: CreatedMonitorNode) {
  const { table, parentCol } = TREE_META[node.level];
  const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id::text AS id FROM ${table} WHERE id = $1::uuid AND ${parentCol} = $2::uuid AND name = $3 AND position = $4 FOR UPDATE`,
    node.id,
    node.parentId,
    node.name,
    node.position,
  );
  if (locked.length !== 1) {
    throw new Error(`Nó criado (${node.name}) foi alterado após a aplicação; rollback cancelado.`);
  }

  const fkRefs = await tx.$queryRawUnsafe<Array<{ relation: string; col: string }>>(
    `SELECT format('%I.%I', n.nspname, t.relname) AS relation, quote_ident(a.attname) AS col
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = c.conkey[1]
       JOIN pg_attribute b ON b.attrelid = c.confrelid AND b.attnum = c.confkey[1]
      WHERE c.contype = 'f' AND c.confrelid = $1::regclass AND cardinality(c.conkey) = 1 AND b.attname = 'id'`,
    table,
  );

  for (const ref of fkRefs) {
    const linked = await tx.$queryRawUnsafe<Array<{ one: number }>>(
      `SELECT 1 AS one FROM ${ref.relation} WHERE ${ref.col} = $1::uuid LIMIT 1`,
      node.id,
    );
    if (linked.length > 0) {
      throw new Error(`Nó criado (${node.name}) ganhou referências em ${ref.relation} após a aplicação; rollback cancelado.`);
    }
  }

  await tx.$executeRawUnsafe(`DELETE FROM ${table} WHERE id = $1::uuid`, node.id);
}

async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
  await rename(temporary, path);
}

function argValue(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const { prisma } = await import('../lib/prisma.js');
  try {
    const rollbackPath = argValue('--rollback');
    if (rollbackPath) {
      const snapshot = JSON.parse(await readFile(rollbackPath, 'utf8')) as ChemistrySnapshot;
      console.log(JSON.stringify({ event: 'iff_chemistry_rollback', ...(await rollbackChemistrySnapshot(prisma, snapshot)) }));
      return;
    }
    const planPath = argValue('--plan');
    if (!planPath) {
      throw new Error('Informe --plan <plano-aplicacao.json> ou --rollback <snapshot.json>.');
    }
    const plan = JSON.parse(await readFile(planPath, 'utf8')) as Plan;
    if (!process.argv.includes('--apply')) {
      const preview = await previewChemistryPlan(prisma, plan);
      const bankSummary = preview.items.reduce<Record<string, number>>(
        (acc, item) => ({ ...acc, [item.action]: (acc[item.action] ?? 0) + 1 }),
        {},
      );
      console.log(
        JSON.stringify({
          event: 'iff_chemistry_preview',
          mode: 'read-only',
          total: preview.items.length,
          ...bankSummary,
          blocked: preview.items
            .filter((item) => item.action === 'blocked')
            .map((item) => ({ id: item.id, reason: item.reason })),
          monitor: {
            found: preview.monitor.found,
            blockedReason: preview.monitor.blockedReason ?? null,
            copiesTotal: preview.monitor.copiesTotal,
            copiesToAlign: preview.monitor.copiesToAlign,
            copiesAlreadyAligned: preview.monitor.copiesAlreadyAligned,
            missingCopyBankIds: preview.monitor.missingCopyBankIds,
            nodesToCreateCount: preview.monitor.nodesToCreate.length,
            nodesToCreate: preview.monitor.nodesToCreate.map((n) => ({ level: n.level, name: n.name })),
          },
        }),
      );
      return;
    }
    const outDir = argValue('--out') ?? dirname(resolve(planPath));
    console.log(JSON.stringify({ event: 'iff_chemistry_apply', ...(await applyChemistryPlan(prisma, plan, outDir)) }));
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
