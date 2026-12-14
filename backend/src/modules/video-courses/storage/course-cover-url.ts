import type { CourseVideoStorage } from './course-video-gcs.storage.js';

export const COURSE_COVER_URL_TTL_MS = 60 * 60_000;
export const COURSE_COVER_MAX_BYTES = 5 * 1024 * 1024;
export const COURSE_COVER_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export function courseCoverKey(courseId: string, uuid: string): string {
  return `video-courses/${courseId}/cover/${uuid}`;
}

// Capa fica no bucket privado de vídeos; o front recebe uma URL assinada de leitura de vida curta.
export async function resolveCourseCoverUrl(storage: CourseVideoStorage, coverKey: string | null | undefined, now: Date = new Date()): Promise<string | null> {
  if (!coverKey) return null;
  try { return await storage.createSignedReadUrl(coverKey, new Date(now.getTime() + COURSE_COVER_URL_TTL_MS)); }
  catch { return null; }
}
