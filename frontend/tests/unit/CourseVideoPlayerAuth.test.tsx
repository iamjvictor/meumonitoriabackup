import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

const hls = vi.hoisted(() => ({ options: null as any }));

vi.mock('hls.js', () => ({
  default: class FakeHls {
    static Events = { ERROR: 'error' };
    static isSupported() { return true; }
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

afterEach(() => {
  cleanup();
  localStorage.clear();
  hls.options = null;
});

it('envia o token da sessão em cada requisição HLS', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-student-token');
  render(<CourseVideoPlayer playbackUrl="http://localhost:53116/manifest.m3u8" title="Aula sintética" />);
  await waitFor(() => expect(hls.options).not.toBeNull());

  const xhr = { withCredentials: false, setRequestHeader: vi.fn() } as unknown as XMLHttpRequest;
  hls.options.xhrSetup(xhr);

  expect(xhr.withCredentials).toBe(true);
  expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer synthetic-student-token');
});

it('conecta a prévia do professor ao HLS com credenciais, token e controle de velocidade', async () => {
  localStorage.setItem('mm_access_token', 'synthetic-teacher-token');
  vi.spyOn(TeacherCourseService, 'getLessonPreview').mockResolvedValue({
    playbackUrl: 'http://localhost:8453/api/v1/teachers/me/courses/c1/lessons/l1/playback/index.m3u8',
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
  hls.options.xhrSetup(xhr);
  expect(xhr.withCredentials).toBe(true);
  expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer synthetic-teacher-token');

  const videoEl = screen.getByLabelText('Prévia da aula Membrana plasmática') as HTMLVideoElement;
  fireEvent.click(screen.getByRole('button', { name: '1.5x' }));
  expect(videoEl.playbackRate).toBe(1.5);
});
