import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCourseProgress, nextProgress, resumePositionFor, type ProgressRow } from '../lesson-progress.js';

const t0 = new Date('2026-12-14T12:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const row = (over: Partial<ProgressRow> = {}): ProgressRow => ({ positionSeconds: 0, watchedSeconds: 0, lastHeartbeatAt: null, completedAt: null, updatedAt: t0, ...over });

test('primeiro pulso: crédito limitado a 120 s; sem pulso anterior a posição é gravada', () => {
  const r = nextProgress(null, { positionSeconds: 70, watchedSeconds: 500 }, 600, t0);
  assert.equal(r.credited, 120); assert.equal(r.row.watchedSeconds, 120); assert.equal(r.row.positionSeconds, 70); assert.deepEqual(r.row.lastHeartbeatAt, t0); assert.equal(r.row.completedAt, null);
});

test('crédito é recortado pelo relógio: pulso de 60 s após 60 s credita 60; pulsos repetidos não inflam', () => {
  let p = nextProgress(null, { positionSeconds: 60, watchedSeconds: 60 }, 600, t0).row;
  const normal = nextProgress(p, { positionSeconds: 120, watchedSeconds: 60 }, 600, at(60)); assert.equal(normal.credited, 60); p = normal.row;
  const inflated = nextProgress(p, { positionSeconds: 180, watchedSeconds: 3_000 }, 600, at(120)); assert.equal(inflated.credited, 62); // 60 s de relógio + 2 s de folga
  assert.equal(inflated.row.watchedSeconds, 182);
});

test('janela de 20 s: segundo pulso rápido é recusado e não altera nada; ended dentro da janela só atualiza posição/conclusão', () => {
  const first = nextProgress(null, { positionSeconds: 10, watchedSeconds: 10 }, 600, t0).row;
  const fast = nextProgress(first, { positionSeconds: 15, watchedSeconds: 5 }, 600, at(5));
  assert.equal(fast.rateLimited, true); assert.equal(fast.changed, false); assert.deepEqual(fast.row, first);
  const endedFast = nextProgress(first, { positionSeconds: 590, watchedSeconds: 500, ended: true }, 600, at(5));
  assert.equal(endedFast.rateLimited, false); assert.equal(endedFast.credited, 0); assert.equal(endedFast.row.watchedSeconds, first.watchedSeconds);
  assert.ok(endedFast.row.completedAt, 'ended com posição ≥ 90% conclui'); assert.deepEqual(endedFast.row.lastHeartbeatAt, first.lastHeartbeatAt); // não renova a janela
});

test('conclusão: ≥ 90% do tempo creditado conclui; 89% não; ended só conclui com posição ≥ 90%', () => {
  const almost = nextProgress(row({ watchedSeconds: 480, lastHeartbeatAt: at(-60) }), { positionSeconds: 540, watchedSeconds: 60 }, 600, t0); // 480+60=540 = 90%
  assert.ok(almost.row.completedAt);
  const below = nextProgress(row({ watchedSeconds: 470, lastHeartbeatAt: at(-60) }), { positionSeconds: 530, watchedSeconds: 60 }, 600, t0); // 530 = 88,3%
  assert.equal(below.row.completedAt, null);
  assert.equal(nextProgress(row({ lastHeartbeatAt: at(-60) }), { positionSeconds: 300, watchedSeconds: 10, ended: true }, 600, t0).row.completedAt, null); // ended no meio do vídeo (pulou?): não conclui
  assert.ok(nextProgress(row({ lastHeartbeatAt: at(-60) }), { positionSeconds: 560, watchedSeconds: 10, ended: true }, 600, t0).row.completedAt);
});

test('aula sem duração: só ended conclui (posição qualquer); nunca por tempo', () => {
  assert.equal(nextProgress(row({ watchedSeconds: 100_000, lastHeartbeatAt: at(-60) }), { positionSeconds: 99, watchedSeconds: 60 }, null, t0).row.completedAt, null);
  assert.ok(nextProgress(row({ lastHeartbeatAt: at(-60) }), { positionSeconds: 10, watchedSeconds: 1, ended: true }, null, t0).row.completedAt);
});

test('aula concluída continua concluída; posição é limitada à duração', () => {
  const done = row({ completedAt: at(-100), lastHeartbeatAt: at(-100) });
  assert.deepEqual(nextProgress(done, { positionSeconds: 1, watchedSeconds: 1 }, 600, t0).row.completedAt, at(-100));
  assert.equal(nextProgress(null, { positionSeconds: 9_999, watchedSeconds: 1 }, 600, t0).row.positionSeconds, 600);
});

test('retomada: última posição; zera se ≥ 95% ou concluída; sem linha = 0', () => {
  assert.equal(resumePositionFor(row({ positionSeconds: 312.7 }), 600), 312);
  assert.equal(resumePositionFor(row({ positionSeconds: 570 }), 600), 0);
  assert.equal(resumePositionFor(row({ positionSeconds: 569 }), 600), 569);
  assert.equal(resumePositionFor(row({ positionSeconds: 100, completedAt: t0 }), 600), 0);
  assert.equal(resumePositionFor(null, 600), 0); assert.equal(resumePositionFor(row({ positionSeconds: 100 }), null), 100);
});

test('progresso do curso: %, concluídas, resume na aula não concluída mais recente; sem progresso = 1ª aula pronta; tudo concluído = null', () => {
  const lessons = [{ id: 'a', durationSeconds: 600, ready: true }, { id: 'b', durationSeconds: 600, ready: true }, { id: 'c', durationSeconds: 600, ready: false }, { id: 'd', durationSeconds: 600, ready: true }];
  const none = buildCourseProgress(lessons, new Map());
  assert.deepEqual(none, { completedLessons: 0, lessonCount: 4, percent: 0, hasProgress: false, resume: { lessonId: 'a', positionSeconds: 0 } });
  const rows = new Map<string, ProgressRow>([['a', row({ completedAt: at(-500), watchedSeconds: 600, updatedAt: at(-500) })], ['d', row({ positionSeconds: 200, watchedSeconds: 200, updatedAt: at(-100) })], ['b', row({ positionSeconds: 50, watchedSeconds: 50, updatedAt: at(-300) })]]);
  const mid = buildCourseProgress(lessons, rows);
  assert.deepEqual(mid, { completedLessons: 1, lessonCount: 4, percent: 25, hasProgress: true, resume: { lessonId: 'd', positionSeconds: 200 } });
  const all = new Map<string, ProgressRow>(lessons.map((l) => [l.id, row({ completedAt: t0, watchedSeconds: 600 })]));
  assert.equal(buildCourseProgress(lessons, all).resume, null); assert.equal(buildCourseProgress(lessons, all).percent, 100);
  assert.deepEqual(buildCourseProgress([], new Map()), { completedLessons: 0, lessonCount: 0, percent: 0, hasProgress: false, resume: null });
});
