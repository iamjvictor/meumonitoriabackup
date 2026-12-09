export type ChatScope = {
  studentId: string;
  teacherId: string;
  monitorId: string;
  subjectId: string;
};

export type ChatAccessInput = {
  userId: string;
  monitorId: string;
  subjectId: string;
};

export interface ChatAccessPort {
  resolveChatScope(input: ChatAccessInput): Promise<ChatScope | null>;
}

/** Prefixo do studentId sintético usado quando o professor dono conversa com o próprio monitor (modo pré-visualização). */
export const TEACHER_PREVIEW_STUDENT_PREFIX = 'teacher-preview:';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function teacherPreviewStudentId(userId: string): string {
  return `${TEACHER_PREVIEW_STUDENT_PREFIX}${userId}`;
}

export function isTeacherPreviewStudentId(studentId: string): boolean {
  return studentId.startsWith(TEACHER_PREVIEW_STUDENT_PREFIX);
}
