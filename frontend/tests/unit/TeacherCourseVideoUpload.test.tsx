import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeacherCourseService } from '../../src/modules/teacher/services/TeacherCourseService';

class FakeXhr {
  upload: { onprogress?: (event: ProgressEvent) => void } = {};
  status = 0;
  responseText = '';
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown;
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  static instances: FakeXhr[] = [];
  constructor() { FakeXhr.instances.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: unknown) {
    this.body = body;
    this.upload.onprogress?.({ loaded: 4, total: 4, lengthComputable: true } as ProgressEvent);
    this.status = 200;
    this.onload?.();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeXhr.instances = [];
});

describe('TeacherCourseService.uploadLessonVideo', () => {
  it('envia o vídeo à sessão GCS com progresso e só conclui após PUT bem sucedido', async () => {
    const completeData = { id: 'course-1', modules: [], readiness: { canPublish: false, pending: [] } };
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ data: { uploadId: 'video-1', uploadUrl: 'http://127.0.0.1:59444/upload/session', method: 'PUT', headers: { 'Content-Type': 'video/mp4' } } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: completeData }) });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('XMLHttpRequest', FakeXhr as any);

    const progress: number[] = [];
    const file = new File(['test'], 'video.mp4', { type: 'video/mp4' });
    const result = await TeacherCourseService.uploadLessonVideo('course-1', 'lesson-1', file, (value) => progress.push(value));

    expect(progress).toEqual([100]);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(FakeXhr.instances[0].method).toBe('PUT');
    expect(FakeXhr.instances[0].url).toBe('http://127.0.0.1:59444/upload/session');
    expect(FakeXhr.instances[0].headers['Content-Type']).toBe('video/mp4');
    expect(FakeXhr.instances[0].body).toBe(file);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result).toBe(completeData);
  });

  it('não chama complete se a sessão GCS recusar o upload', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({
      ok: true, status: 201,
      json: async () => ({ data: { uploadId: 'video-1', uploadUrl: 'http://127.0.0.1:59444/upload/session', method: 'PUT', headers: {} } }),
    });
    vi.stubGlobal('fetch', fetcher);
    class RejectedXhr extends FakeXhr {
      override send(body: unknown) { this.body = body; this.status = 403; this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', RejectedXhr as any);

    await expect(TeacherCourseService.uploadLessonVideo('course-1', 'lesson-1', new File(['x'], 'video.mp4', { type: 'video/mp4' }), () => undefined))
      .rejects.toThrow('O envio foi recusado (código 403).');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
