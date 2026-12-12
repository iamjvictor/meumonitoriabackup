import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

const hls = vi.hoisted(() => ({ options: null as any, levels: [] as any[], currentLevel: -1 }));

vi.mock('hls.js', () => ({
  default: class FakeHls {
    static Events = { ERROR: 'error' };
    static isSupported() { return true; }
    levels = hls.levels;
    get currentLevel() { return hls.currentLevel; }
    constructor(options: any) { hls.options = options; }
    on() {}
    loadSource() {}
    attachMedia() {}
    destroy() {}
  },
}));

import { CourseVideoPlayer } from '../../src/modules/student/components/CourseVideoPlayer';
import { LessonVideoPanel } from '../../src/modules/teacher/components/courses/CourseLessonParts';
import { TeacherCourseService } from '../../src/modules/teacher/services/TeacherCourseService';
import { fireEvent, screen } from '@testing-library/react';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
  localStorage.clear();
  hls.options = null;
  hls.levels = [];
  hls.currentLevel = -1;
});

it('envia o token da sessão em cada requisição HLS', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-student-token');
  render(<CourseVideoPlayer playbackUrl="http://localhost:53116/manifest.m3u8" title="Aula sintética" />);
  await waitFor(() => expect(hls.options).not.toBeNull());

  const xhr = { withCredentials: false, setRequestHeader: vi.fn() } as unknown as XMLHttpRequest;
  hls.options.xhrSetup(xhr, 'http://localhost:8443/api/v1/student/courses/c1/lessons/l1/playback/index.m3u8');

  expect(xhr.withCredentials).toBe(true);
  expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer synthetic-student-token');
});

it('não envia credenciais nem Authorization para URL de outra origem (segmento assinado do R2)', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-student-token');
  render(<CourseVideoPlayer playbackUrl="http://localhost:8443/manifest.m3u8" title="Aula sintética" />);
  await waitFor(() => expect(hls.options).not.toBeNull());

  const xhr = { withCredentials: false, setRequestHeader: vi.fn() } as unknown as XMLHttpRequest;
  hls.options.xhrSetup(xhr, 'https://conta.r2.cloudflarestorage.com/seg0.ts?X-Amz-Signature=abc');

  expect(xhr.withCredentials).toBe(false);
  expect(xhr.setRequestHeader).not.toHaveBeenCalled();
});

it('liga ABR automático limitado ao tamanho do player', async () => {
  render(<CourseVideoPlayer playbackUrl="http://localhost:8443/manifest.m3u8" title="Aula sintética" />);
  await waitFor(() => expect(hls.options).not.toBeNull());
  expect(hls.options.capLevelToPlayerSize).toBe(true);
  expect(hls.options.startLevel).toBe(-1);
});

it('envia heartbeat a cada 60 s tocando e ao pausar, sem quebrar se falhar', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-student-token');
  hls.levels = [{ height: 360 }, { height: 720 }];
  hls.currentLevel = 1;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { container } = render(
    <CourseVideoPlayer playbackUrl="http://localhost:8443/manifest.m3u8" title="Aula sintética" courseId="c1" lessonId="l1" />,
  );
  await waitFor(() => expect(hls.options).not.toBeNull());
  const video = container.querySelector('video') as HTMLVideoElement;
  const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;

  fireEvent(video, new Event('playing'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('http://localhost:8443/api/v1/student/courses/c1/lessons/l1/playback/heartbeat');
  expect(init.method).toBe('POST');
  expect(init.headers.Authorization).toBe('Bearer synthetic-student-token');
  const body = JSON.parse(init.body);
  expect(body).toMatchObject({ level: '720p', bufferingMs: 0 });
  expect(body.watchedSeconds).toBeGreaterThanOrEqual(59);

  // segundo heartbeat: delta desde o primeiro (não acumulado)
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const second = JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(second.watchedSeconds).toBeGreaterThanOrEqual(59);
  expect(second.watchedSeconds).toBeLessThanOrEqual(61);

  fetchMock.mockRejectedValueOnce(new Error('rede'));
  fireEvent(video, new Event('pause'));
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const third = JSON.parse(fetchMock.mock.calls[2][1].body);
  expect(third.watchedSeconds).toBeGreaterThanOrEqual(0);
  expect(third.watchedSeconds).toBeLessThanOrEqual(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('conecta a prévia do professor ao HLS com credenciais, token e controle de velocidade', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-teacher-token');
  vi.spyOn(TeacherCourseService, 'getLessonPreview').mockResolvedValue({
    playbackUrl: 'http://localhost:8443/api/v1/teachers/me/courses/c1/lessons/l1/playback/index.m3u8',
    captions: [],
  });

  render(
    <LessonVideoPanel
      courseId="c1"
      lesson={{ id: 'l1', title: 'Membrana plasmática', position: 0, video: { status: 'READY', hasCaptions: false } }}
      busy={false}
      onPickFile={() => {}}
      onRetry={() => {}}
      onReprocess={() => {}}
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: /prévia como aluno/i }));
  await waitFor(() => expect(hls.options).not.toBeNull());

  const xhr = { withCredentials: false, setRequestHeader: vi.fn() } as unknown as XMLHttpRequest;
  hls.options.xhrSetup(xhr, 'http://localhost:8443/api/v1/teachers/me/courses/c1/lessons/l1/playback/index.m3u8');
  expect(xhr.withCredentials).toBe(true);
  expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer synthetic-teacher-token');

  const videoEl = screen.getByLabelText('Prévia da aula Membrana plasmática') as HTMLVideoElement;
  fireEvent.click(screen.getByRole('button', { name: '1.5x' }));
  expect(videoEl.playbackRate).toBe(1.5);
});
