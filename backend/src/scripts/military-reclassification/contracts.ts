import { z } from 'zod';

const label = z.string().trim().min(1);
export const levels = ['subject', 'topic', 'subtopic'] as const;

export const classificationSchema = z.object({
  subject: label.nullable(),
  topic: label.nullable(),
  subtopic: label.nullable(),
});

export const blockerCodes = [
  'CONFLICTING_EVIDENCE', 'INCOMPLETE_TEXT', 'FIGURE_DEPENDENT', 'MANUAL_EDIT',
  'UNRESOLVED_DUPLICATE', 'UNKNOWN_MANUAL_HISTORY', 'UNKNOWN_LINKS', 'LINKED_COPY',
  'UNRESOLVED_ORIGIN', 'INSUFFICIENT_EVIDENCE', 'INCOMPATIBLE_HIERARCHY',
  'DEEPER_EXISTING_PATH', 'NO_CLASSIFICATION', 'INACTIVE_ITEM',
  'UNRECONCILED_UNIVERSE', 'UNVERIFIED_TAXONOMY', 'UNVERIFIED_OFFICIAL_PROGRAM',
] as const;
export type Blocker = typeof blockerCodes[number];

export const scopeSchema = z.object({
  group: label,
  institution: label,
  board: label.nullable(),
  contest: label,
  modality: label,
  specialty: label.nullable(),
  phase: label.nullable(),
  applicationYear: z.number().int().nullable(),
  admissionYear: z.number().int().nullable(),
  edition: label,
  paper: label,
});

export const itemSchema = z.object({
  id: label,
  statement: z.string(),
  alternatives: z.array(z.string()),
  rawOrigin: z.record(z.string(), z.unknown()),
  current: classificationSchema,
  manualFields: z.array(z.enum(levels)).nullable(),
  incomplete: z.boolean(),
  figureDependent: z.boolean(),
  duplicateFingerprint: label.nullable().optional(),
  linkedCopies: z.number().int().nonnegative().nullable().optional(),
});

export const findingSchema = <T extends z.ZodType>(value: T) => z.object({
  value,
  confidence: z.enum(['high', 'medium', 'low']),
  rule: label,
  evidence: z.array(label).min(1),
});

export const assessmentSchema = z.object({
  sufficientTopic: findingSchema(label).optional(),
  candidates: z.partialRecord(z.enum(levels), findingSchema(label)),
  secondary: z.array(findingSchema(classificationSchema)).optional(),
  blockers: z.array(z.enum(blockerCodes)).optional(),
});

export type ClassificationPath = z.infer<typeof classificationSchema>;
export type Scope = z.infer<typeof scopeSchema>;
export type MilitaryItem = z.infer<typeof itemSchema>;
export type PedagogicalAssessment = z.infer<typeof assessmentSchema>;
export type OriginFinding = z.infer<ReturnType<typeof findingSchema<typeof scopeSchema>>>;
export type Finding<T> = {
  value: T;
  confidence: 'high' | 'medium' | 'low';
  rule: string;
  evidence: string[];
};
