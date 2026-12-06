import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../core/errors/app-error.js';
import { temporaryPositions } from './reorder.js';
import { serializable, setPositions } from './transaction.js';

const schema = z.object({
  leafId: z.string().uuid(),
  expectedSourceParentId: z.string().uuid(),
  targetParentId: z.string().uuid(),
  expectedSourceIds: z.array(z.string().uuid()).max(10_000),
  expectedTargetIds: z.array(z.string().uuid()).max(10_000),
  targetIndex: z.number().int().nonnegative(),
}).strict();

function fail(code: string, statusCode: number, publicMessage: string): never {
  throw new AppError({ code, statusCode, publicMessage });
}

export async function moveLeaf(userId: string, monitorId: string, raw: unknown, db: PrismaClient = prisma) {
  const result = schema.safeParse(raw);
  if (!result.success) fail('VALIDATION_ERROR', 400, 'Movimento inválido.');
  const input = result.data;

  return serializable(db, async (tx) => {
    const owner = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM monitors m
      JOIN teachers t ON t.id = m.teacher_id
      WHERE m.id = ${monitorId}::uuid AND t.user_id = ${userId}::uuid
      FOR UPDATE OF m
    `;
    if (!owner.length) fail('MONITOR_NOT_FOUND', 404, 'Monitor não encontrado.');

    const leaf = await tx.monitorSubsubtopic.findFirst({
      where: { id: input.leafId, monitorSubtopic: { monitorTopic: { subject: { monitorId } } } },
      include: { monitorSubtopic: { include: { monitorTopic: { select: { id: true, subjectId: true } } } } },
    });
    if (!leaf) fail('NODE_NOT_FOUND', 404, 'Pasta não encontrada.');
    if (leaf.monitorSubtopicId !== input.expectedSourceParentId) fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
    if (input.targetParentId === leaf.monitorSubtopicId) fail('INVALID_DESTINATION', 400, 'Para reordenar nesta pasta, use a reordenação.');

    const target = await tx.monitorSubtopic.findFirst({
      where: { id: input.targetParentId, monitorTopic: { subject: { monitorId } } },
      select: { id: true, monitorTopicId: true, monitorTopic: { select: { subjectId: true } } },
    });
    if (!target) fail('PARENT_NOT_FOUND', 404, 'Destino não encontrado.');

    const sourceTopicId = leaf.monitorSubtopic.monitorTopic.id;
    const sourceSubjectId = leaf.monitorSubtopic.monitorTopic.subjectId;
    const targetTopicId = target.monitorTopicId;
    const targetSubjectId = target.monitorTopic.subjectId;
    const source = await tx.monitorSubsubtopic.findMany({
      where: { monitorSubtopicId: leaf.monitorSubtopicId },
      orderBy: { position: 'asc' },
      select: { id: true, name: true, position: true },
    });
    const destination = await tx.monitorSubsubtopic.findMany({
      where: { monitorSubtopicId: target.id },
      orderBy: { position: 'asc' },
      select: { id: true, name: true, position: true },
    });
    const matchesExpected = (actual: Array<{ id: string }>, expected: string[]) =>
      actual.length === expected.length && actual.every((node, index) => node.id === expected[index]);
    if (!matchesExpected(source, input.expectedSourceIds) || !matchesExpected(destination, input.expectedTargetIds)) {
      fail('STALE_STRUCTURE', 409, 'A estrutura mudou. Atualize e tente novamente.');
    }
    if (input.targetIndex > destination.length) fail('INVALID_DESTINATION', 400, 'Posição inválida.');
    if (destination.some((node) => node.name.trim().toLocaleLowerCase('pt-BR') === leaf.name.trim().toLocaleLowerCase('pt-BR')))
      fail('NAME_CONFLICT', 409, 'Já existe uma pasta com esse nome no destino.');

    const questions = await tx.question.findMany({
      where: { subsubtopicId: leaf.id },
      select: { id: true, subjectId: true, topicId: true, subtopicId: true, subsubtopicId: true },
    });
    const selections = await tx.monitorQuestionBankSelection.findMany({
      where: { monitorSubsubtopicId: leaf.id },
      select: { id: true, monitorTopicId: true, monitorSubtopicId: true, selectionKey: true },
    });
    if (questions.some((question) => question.subjectId !== sourceSubjectId || question.topicId !== sourceTopicId || question.subtopicId !== leaf.monitorSubtopicId || question.subsubtopicId !== leaf.id))
      fail('INCONSISTENT_LINKS', 409, 'Há questões com vínculos inconsistentes; revise antes de mover.');
    if (selections.some((selection) => selection.monitorTopicId !== sourceTopicId || selection.monitorSubtopicId !== leaf.monitorSubtopicId))
      fail('INCONSISTENT_LINKS', 409, 'Há seleções com vínculos inconsistentes; revise antes de mover.');

    const selectionIds = selections.map((selection) => selection.id);
    const movingKeys = new Set(selections.map((selection) => selection.selectionKey));
    const conflictingSelection = movingKeys.size
      ? await tx.monitorQuestionBankSelection.findFirst({
        where: { monitorTopicId: targetTopicId, selectionKey: { in: [...movingKeys] }, id: { notIn: selectionIds } },
        select: { id: true },
      })
      : null;
    if (conflictingSelection) fail('SELECTION_CONFLICT', 409, 'O destino já possui uma seleção de questões igual.');

    const questionIds = questions.map((question) => question.id);
    if (sourceTopicId !== targetTopicId && questionIds.length) {
      const collision = await tx.questionTopic.findFirst({
        where: { questionId: { in: questionIds }, topicId: targetTopicId },
        select: { questionId: true },
      });
      if (collision) fail('QUESTION_TOPIC_CONFLICT', 409, 'Uma questão já está vinculada ao tópico de destino.');
    }

    const combined = [...source, ...destination];
    const temporary = temporaryPositions(combined.map((node) => node.position));
    await setPositions(tx, 'monitor_subsubtopics', combined.map((node, index) => ({ id: node.id, position: temporary[index]! })));
    await tx.monitorSubsubtopic.update({ where: { id: leaf.id }, data: { monitorSubtopicId: target.id } });
    if (questionIds.length) {
      await tx.question.updateMany({
        where: { id: { in: questionIds }, subsubtopicId: leaf.id },
        data: { subjectId: targetSubjectId, topicId: targetTopicId, subtopicId: target.id },
      });
      if (sourceTopicId !== targetTopicId) {
        await tx.questionTopic.updateMany({ where: { questionId: { in: questionIds }, topicId: sourceTopicId }, data: { topicId: targetTopicId } });
        await tx.weeklySimulationItem.updateMany({ where: { questionId: { in: questionIds }, topicId: sourceTopicId }, data: { subjectId: targetSubjectId, topicId: targetTopicId } });
      }
    }
    if (selectionIds.length) {
      await tx.monitorQuestionBankSelection.updateMany({
        where: { id: { in: selectionIds }, monitorSubsubtopicId: leaf.id },
        data: { monitorTopicId: targetTopicId, monitorSubtopicId: target.id },
      });
    }

    const sourceOrder = source.filter((node) => node.id !== leaf.id).map((node) => node.id);
    const targetOrder = destination.map((node) => node.id);
    targetOrder.splice(input.targetIndex, 0, leaf.id);
    await setPositions(tx, 'monitor_subsubtopics', sourceOrder.map((id, position) => ({ id, position })));
    await setPositions(tx, 'monitor_subsubtopics', targetOrder.map((id, position) => ({ id, position })));
    return { leafId: leaf.id, sourceParentId: leaf.monitorSubtopicId, targetParentId: target.id };
  });
}
