/**
 * Progresso do aluno nas videoaulas. Regras (Tech Lead, 2026-12-14):
 * - concluída = tempo assistido creditado ≥ 90% de durationSeconds, ou evento `ended` com posição ≥ 90%; aula sem duração: só por `ended`;
 * - retomada: volta à última posição; zera se a posição ≥ 95% da duração ou se a aula está concluída;
 * - o crédito de cada pulso é recortado pelo relógio entre pulsos (pulsos repetidos/rápidos não inflam); 1 pulso a cada 20 s por aluno e aula.
 * Funções puras: o armazenamento (Postgres ou memória) só aplica `nextProgress` sob trava.
 */
export const HEARTBEAT_MIN_INTERVAL_MS = 20_000;
export const HEARTBEAT_CLOCK_SLACK_SECONDS = 2;
export const HEARTBEAT_FIRST_PULSE_MAX_SECONDS = 120;
export const COMPLETION_RATIO = 0.9;
export const RESUME_RESET_RATIO = 0.95;

export type ProgressRow = { positionSeconds: number; watchedSeconds: number; lastHeartbeatAt: Date | null; completedAt: Date | null; updatedAt: Date };
export type ProgressRowWithIds = ProgressRow & { studentId: string; courseId: string; lessonId: string };
export type Pulse = { positionSeconds: number; watchedSeconds: number; ended?: boolean };

export const emptyRow = (): ProgressRow => ({ positionSeconds: 0, watchedSeconds: 0, lastHeartbeatAt: null, completedAt: null, updatedAt: new Date(0) });

export function isCompletedBy(row: { watchedSeconds: number; positionSeconds: number }, durationSeconds: number | null, ended: boolean): boolean {
  if (durationSeconds && durationSeconds > 0) return row.watchedSeconds >= COMPLETION_RATIO * durationSeconds || (ended && row.positionSeconds >= COMPLETION_RATIO * durationSeconds);
  return ended; // sem duração conhecida só o fim do vídeo conclui
}

export type NextProgress = { row: ProgressRow; rateLimited: boolean; credited: number; changed: boolean };

/** Aplica um pulso. Dentro da janela de 20 s: 429, exceto `ended`, que só atualiza posição/conclusão (nunca crédito) e não renova a janela. */
export function nextProgress(prev: ProgressRow | null, pulse: Pulse, durationSeconds: number | null, now: Date): NextProgress {
  const base = prev ?? emptyRow(); const ended = pulse.ended === true;
  const cap = durationSeconds && durationSeconds > 0 ? durationSeconds : Number.POSITIVE_INFINITY;
  const position = Math.min(Math.max(0, pulse.positionSeconds), cap);
  const sinceMs = base.lastHeartbeatAt ? now.getTime() - base.lastHeartbeatAt.getTime() : null;
  const inWindow = sinceMs !== null && sinceMs >= 0 && sinceMs < HEARTBEAT_MIN_INTERVAL_MS;
  if (inWindow) {
    if (!ended) return { row: base, rateLimited: true, credited: 0, changed: false };
    const completedAt = base.completedAt ?? (isCompletedBy({ watchedSeconds: base.watchedSeconds, positionSeconds: position }, durationSeconds, true) ? now : null);
    return { row: { ...base, positionSeconds: position, completedAt, updatedAt: now }, rateLimited: false, credited: 0, changed: true };
  }
  const allowed = sinceMs === null || sinceMs < 0 ? HEARTBEAT_FIRST_PULSE_MAX_SECONDS : sinceMs / 1000 + HEARTBEAT_CLOCK_SLACK_SECONDS;
  const credited = Math.max(0, Math.min(pulse.watchedSeconds, allowed));
  const watchedSeconds = base.watchedSeconds + credited;
  const completedAt = base.completedAt ?? (isCompletedBy({ watchedSeconds, positionSeconds: position }, durationSeconds, ended) ? now : null);
  return { row: { positionSeconds: position, watchedSeconds, lastHeartbeatAt: now, completedAt, updatedAt: now }, rateLimited: false, credited, changed: true };
}

export function resumePositionFor(row: ProgressRow | null | undefined, durationSeconds: number | null): number {
  if (!row || row.completedAt) return 0;
  if (durationSeconds && durationSeconds > 0 && row.positionSeconds >= RESUME_RESET_RATIO * durationSeconds) return 0;
  return Math.max(0, Math.floor(row.positionSeconds));
}

export type LessonProgressView = { positionSeconds: number; watchedSeconds: number; completed: boolean; completedAt: string | null };
export const lessonProgressView = (row: ProgressRow | null | undefined): LessonProgressView => ({
  positionSeconds: row ? Math.floor(row.positionSeconds) : 0, watchedSeconds: row ? Math.floor(row.watchedSeconds) : 0,
  completed: Boolean(row?.completedAt), completedAt: row?.completedAt?.toISOString() ?? null,
});

export type CourseProgressView = { completedLessons: number; lessonCount: number; percent: number; hasProgress: boolean; resume: { lessonId: string; positionSeconds: number } | null };
export type OrderedLesson = { id: string; durationSeconds: number | null; ready: boolean };

/** `lessons` na ordem de exibição. resume = aula NÃO concluída com pulso mais recente (posição já zerada se ≥95%); sem progresso: 1ª aula pronta; tudo concluído: null. */
export function buildCourseProgress(lessons: OrderedLesson[], rows: Map<string, ProgressRow>): CourseProgressView {
  const lessonCount = lessons.length;
  const completedLessons = lessons.filter((l) => rows.get(l.id)?.completedAt).length;
  const hasProgress = lessons.some((l) => { const r = rows.get(l.id); return Boolean(r && (r.completedAt || r.watchedSeconds > 0)); });
  const open = lessons.filter((l) => l.ready && !rows.get(l.id)?.completedAt);
  const started = open.filter((l) => (rows.get(l.id)?.watchedSeconds ?? 0) > 0 || (rows.get(l.id)?.positionSeconds ?? 0) > 0)
    .sort((a, b) => (rows.get(b.id)!.updatedAt.getTime() - rows.get(a.id)!.updatedAt.getTime()));
  const pick = started[0] ?? open[0];
  const resume = pick ? { lessonId: pick.id, positionSeconds: resumePositionFor(rows.get(pick.id), pick.durationSeconds) } : null;
  return { completedLessons, lessonCount, percent: lessonCount ? Math.round((completedLessons / lessonCount) * 100) : 0, hasProgress, resume };
}
