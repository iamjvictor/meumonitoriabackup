import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../core/errors/app-error.js';
import { temporaryPositions } from './reorder.js';
import { serializable, setPositions } from './transaction.js';

const schema = z.object({
  kind: z.enum(['topic', 'subtopic']),
  nodeId: z.string().uuid(),
  expectedSourceParentId: z.string().uuid(),
  targetParentId: z.string().uuid(),
  expectedSourceIds: z.array(z.string().uuid()).max(10_000),
  expectedTargetIds: z.array(z.string().uuid()).max(10_000),
  targetIndex: z.number().int().nonnegative(),
}).strict();

function fail(code: string, statusCode: number, publicMessage: string): never {
  throw new AppError({ code, statusCode, publicMessage });
}

const sameIds = (actual: Array<{ id: string }>, expected: string[]) =>
  actual.length === expected.length && actual.every((node, index) => node.id === expected[index]);

export async function moveParent(userId: string, monitorId: string, raw: unknown, db: PrismaClient = prisma) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) fail('VALIDATION_ERROR', 400, 'Movimento inválido.');
  const input = parsed.data;

  return serializable(db, async (tx) => {
    const owner = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM monitors m JOIN teachers t ON t.id = m.teacher_id
      WHERE m.id = ${monitorId}::uuid AND t.user_id = ${userId}::uuid
      FOR UPDATE OF m
    `;
    if (!owner.length) fail('MONITOR_NOT_FOUND', 404, 'Monitor não encontrado.');

    if (input.kind === 'topic') {
      const node = await tx.monitorTopic.findFirst({ where: { id: input.nodeId, subject: { monitorId } }, select: { id: true, name: true, position: true, subjectId: true } });
      const target = await tx.monitorSubject.findFirst({ where: { id: input.targetParentId, monitorId }, select: { id: true } });
      if (!node) fail('NODE_NOT_FOUND', 404, 'Tópico não encontrado.');
      if (!target) fail('PARENT_NOT_FOUND', 404, 'Matéria de destino não encontrada.');
      if (node.subjectId !== input.expectedSourceParentId) fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
      if (target.id === node.subjectId) fail('INVALID_DESTINATION', 400, 'Use a reordenação para mover dentro da mesma matéria.');

      const source = await tx.monitorTopic.findMany({ where: { subjectId: node.subjectId }, orderBy: { position: 'asc' }, select: { id: true, name: true, position: true } });
      const destination = await tx.monitorTopic.findMany({ where: { subjectId: target.id }, orderBy: { position: 'asc' }, select: { id: true, name: true, position: true } });
      if (!sameIds(source, input.expectedSourceIds) || !sameIds(destination, input.expectedTargetIds)) fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
      if (input.targetIndex > destination.length) fail('INVALID_DESTINATION', 400, 'Posição inválida.');
      if (destination.some((item) => item.name.trim().toLocaleLowerCase('pt-BR') === node.name.trim().toLocaleLowerCase('pt-BR'))) fail('NAME_CONFLICT', 409, 'Já existe um tópico com esse nome no destino.');

      const questions = await tx.question.findMany({ where: { topicId: node.id }, select: { id: true, subjectId: true } });
      if (questions.some((item) => item.subjectId !== node.subjectId)) fail('INCONSISTENT_LINKS', 409, 'Há questões com matéria inconsistente; revise antes de mover.');
      const docs = await tx.monitorDocument.findMany({
        where: { OR: [{ topicId: node.id }, { topicLinks: { some: { topicId: node.id } } }] },
        select: { id: true, subjectId: true, topicLinks: { select: { topicId: true, topic: { select: { subjectId: true } } } } },
      });
      if (docs.some((item) => item.subjectId !== node.subjectId || item.topicLinks.some((link) => link.topicId !== node.id && link.topic.subjectId !== target.id))) fail('INCONSISTENT_LINKS', 409, 'Há documentos com classificação cruzada; revise antes de mover.');
      const chunks = await tx.documentChunk.findMany({
        where: { topicLinks: { some: { topicId: node.id } } },
        select: { id: true, subjectId: true, topicLinks: { select: { topicId: true, topic: { select: { subjectId: true } } } } },
      });
      if (chunks.some((item) => item.subjectId !== node.subjectId || item.topicLinks.some((link) => link.topicId !== node.id && link.topic.subjectId !== target.id))) fail('INCONSISTENT_LINKS', 409, 'Há trechos com classificação cruzada; revise antes de mover.');

      const all = [...source, ...destination];
      const temporary = temporaryPositions(all.map((item) => item.position));
      await setPositions(tx, 'monitor_topics', all.map((item, index) => ({ id: item.id, position: temporary[index]! })));
      await tx.monitorTopic.update({ where: { id: node.id }, data: { subjectId: target.id } });
      await tx.question.updateMany({ where: { topicId: node.id }, data: { subjectId: target.id } });
      const documentIds = docs.map((item) => item.id);
      const chunkIds = chunks.map((item) => item.id);
      if (documentIds.length) await tx.monitorDocument.updateMany({ where: { id: { in: documentIds } }, data: { subjectId: target.id } });
      if (chunkIds.length) await tx.documentChunk.updateMany({ where: { id: { in: chunkIds } }, data: { subjectId: target.id } });
      await tx.flashcard.updateMany({ where: { topicId: node.id }, data: { subjectId: target.id } });
      await tx.weeklySimulationItem.updateMany({ where: { topicId: node.id }, data: { subjectId: target.id } });

      const sourceOrder = source.filter((item) => item.id !== node.id).map((item) => item.id);
      const targetOrder = destination.map((item) => item.id);
      targetOrder.splice(input.targetIndex, 0, node.id);
      await setPositions(tx, 'monitor_topics', sourceOrder.map((id, position) => ({ id, position })));
      await setPositions(tx, 'monitor_topics', targetOrder.map((id, position) => ({ id, position })));
      return { kind: input.kind, nodeId: node.id, sourceParentId: node.subjectId, targetParentId: target.id };
    }

    const node = await tx.monitorSubtopic.findFirst({
      where: { id: input.nodeId, monitorTopic: { subject: { monitorId } } },
      select: { id: true, name: true, position: true, monitorTopicId: true, monitorTopic: { select: { subjectId: true } } },
    });
    const target = await tx.monitorTopic.findFirst({ where: { id: input.targetParentId, subject: { monitorId } }, select: { id: true, subjectId: true } });
    if (!node) fail('NODE_NOT_FOUND', 404, 'Subtópico não encontrado.');
    if (!target) fail('PARENT_NOT_FOUND', 404, 'Tópico de destino não encontrado.');
    if (node.monitorTopicId !== input.expectedSourceParentId) fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
    if (target.id === node.monitorTopicId) fail('INVALID_DESTINATION', 400, 'Use a reordenação para mover dentro do mesmo tópico.');

    const source = await tx.monitorSubtopic.findMany({ where: { monitorTopicId: node.monitorTopicId }, orderBy: { position: 'asc' }, select: { id: true, name: true, position: true } });
    const destination = await tx.monitorSubtopic.findMany({ where: { monitorTopicId: target.id }, orderBy: { position: 'asc' }, select: { id: true, name: true, position: true } });
    if (!sameIds(source, input.expectedSourceIds) || !sameIds(destination, input.expectedTargetIds)) fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
    if (input.targetIndex > destination.length) fail('INVALID_DESTINATION', 400, 'Posição inválida.');
    if (destination.some((item) => item.name.trim().toLocaleLowerCase('pt-BR') === node.name.trim().toLocaleLowerCase('pt-BR'))) fail('NAME_CONFLICT', 409, 'Já existe um subtópico com esse nome no destino.');

    const leaves = await tx.monitorSubsubtopic.findMany({ where: { monitorSubtopicId: node.id }, select: { id: true } });
    const leafIds = leaves.map((item) => item.id);
    const questions = await tx.question.findMany({ where: { OR: [{ subtopicId: node.id }, { subsubtopicId: { in: leafIds } }] }, select: { id: true, subjectId: true, topicId: true, subtopicId: true, subsubtopicId: true } });
    if (questions.some((item) => item.subjectId !== node.monitorTopic.subjectId || item.topicId !== node.monitorTopicId || item.subtopicId !== node.id || (item.subsubtopicId !== null && !leafIds.includes(item.subsubtopicId)))) fail('INCONSISTENT_LINKS', 409, 'Há questões com classificação inconsistente; revise antes de mover.');
    const questionIds = questions.map((item) => item.id);
    const selections = await tx.monitorQuestionBankSelection.findMany({
      where: { OR: [{ monitorSubtopicId: node.id }, ...(leafIds.length ? [{ monitorSubsubtopicId: { in: leafIds } }] : [])] },
      select: { id: true, monitorTopicId: true, monitorSubtopicId: true, selectionKey: true },
    });
    if (selections.some((item) => item.monitorTopicId !== node.monitorTopicId || (item.monitorSubtopicId !== node.id && !leafIds.includes(item.monitorSubtopicId ?? '')))) fail('INCONSISTENT_LINKS', 409, 'Há seleções com classificação inconsistente; revise antes de mover.');
    const selectionKeys = [...new Set(selections.map((item) => item.selectionKey))];
    if (selectionKeys.length && await tx.monitorQuestionBankSelection.findFirst({ where: { monitorTopicId: target.id, selectionKey: { in: selectionKeys } }, select: { id: true } })) fail('SELECTION_CONFLICT', 409, 'O destino já possui uma seleção de questões igual.');
    if (questionIds.length) {
      const topicCollision = await tx.questionTopic.findFirst({ where: { questionId: { in: questionIds }, topicId: target.id }, select: { questionId: true } });
      if (topicCollision) fail('QUESTION_TOPIC_CONFLICT', 409, 'Uma questão já está vinculada ao tópico de destino.');
    }

    const all = [...source, ...destination];
    const temporary = temporaryPositions(all.map((item) => item.position));
    await setPositions(tx, 'monitor_subtopics', all.map((item, index) => ({ id: item.id, position: temporary[index]! })));
    await tx.monitorSubtopic.update({ where: { id: node.id }, data: { monitorTopicId: target.id } });
    if (questionIds.length) {
      await tx.question.updateMany({ where: { id: { in: questionIds } }, data: { subjectId: target.subjectId, topicId: target.id } });
      await tx.questionTopic.updateMany({ where: { questionId: { in: questionIds }, topicId: node.monitorTopicId }, data: { topicId: target.id } });
      await tx.weeklySimulationItem.updateMany({ where: { questionId: { in: questionIds }, topicId: node.monitorTopicId }, data: { subjectId: target.subjectId, topicId: target.id } });
    }
    if (selections.length) await tx.monitorQuestionBankSelection.updateMany({ where: { id: { in: selections.map((item) => item.id) } }, data: { monitorTopicId: target.id } });
    const sourceOrder = source.filter((item) => item.id !== node.id).map((item) => item.id);
    const targetOrder = destination.map((item) => item.id);
    targetOrder.splice(input.targetIndex, 0, node.id);
    await setPositions(tx, 'monitor_subtopics', sourceOrder.map((id, position) => ({ id, position })));
    await setPositions(tx, 'monitor_subtopics', targetOrder.map((id, position) => ({ id, position })));
    return { kind: input.kind, nodeId: node.id, sourceParentId: node.monitorTopicId, targetParentId: target.id };
  });
}
