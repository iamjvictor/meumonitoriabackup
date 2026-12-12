import { z } from 'zod';
import { MAX_CATALOG_PRICE_CENTS } from '../modules/payments/domain/gross-pricing.js';

const monitorTopicSchema = z.object({
  name: z.string().trim().min(2).max(1086),
  definition: z.string().trim().max(4000).optional(),
});

const monitorSubjectSchema = z.object({
  name: z.string().trim().min(2).max(120),
  topics: z.array(monitorTopicSchema).min(1).max(500),
});

const questionBankSelectionSchema = z.object({
  subject: z.string().trim().min(2).max(120),
  topic: z.string().trim().min(2).max(360),
  examType: z.string().trim().min(1).max(60),
  board: z.string().trim().max(120).optional().nullable(),
  subtopic: z.string().trim().max(360).optional().nullable(),
  subsubtopic: z.string().trim().max(360).optional().nullable(),
}).superRefine((selection, context) => {
  if (selection.subsubtopic && !selection.subtopic) {
    context.addIssue({
      code: 'custom',
      path: ['subtopic'],
      message: 'subtopic is required when subsubtopic is provided',
    });
  }
});

export const createMonitorSchema = z.object({
  name: z.string().trim().min(3).max(120),
  description: z.string().trim().max(500).optional(),
  priceCents: z.number().int().min(500, 'O preço mensal deve ser de pelo menos R$ 5,00.').max(MAX_CATALOG_PRICE_CENTS).optional(),
  subjects: z.array(monitorSubjectSchema).min(1).max(20),
  questionBankSelections: z.array(questionBankSelectionSchema).max(5000).optional(),
  totalSelectedQuestions: z.number().int().min(0).max(500000).optional(),
});

export const addMonitorSubjectsSchema = z.object({
  name: z.string().trim().min(3).max(120).optional(),
  description: z.string().trim().max(500).optional().nullable(),
  subjects: z.array(monitorSubjectSchema.extend({ id: z.string().uuid().optional() })).min(1).max(20),
  questionBankSelections: z.array(questionBankSelectionSchema).max(5000).optional(),
}).strict();

export const monitorIdParamsSchema = z.object({
  monitorId: z.string().uuid(),
});

export const updateMonitorSchema = z.object({
  name: z.string().trim().min(3).max(120).optional(),
  description: z.string().trim().max(500).optional().nullable(),
  avatarUrl: z.string().trim().optional().nullable(),
  detailedDescription: z.string().trim().max(2000).optional().nullable(),
  priceCents: z.number().int().min(500, 'O preço mensal deve ser de pelo menos R$ 5,00.').max(MAX_CATALOG_PRICE_CENTS).optional(),
  status: z.enum(['DRAFT', 'READY_TO_PUBLISH', 'PUBLISHED', 'PAUSED', 'ARCHIVED']).optional(),
});

export type CreateMonitorInput = z.infer<typeof createMonitorSchema>;
export type AddMonitorSubjectsInput = z.infer<typeof addMonitorSubjectsSchema>;
export type UpdateMonitorInput = z.infer<typeof updateMonitorSchema>;
