const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';

export type StudentCourseVideoStatus = 'NONE' | 'UPLOADING' | 'PROCESSING' | 'READY' | 'FAILED';

export interface StudentCourseSummary {
  id: string;
  title: string;
  description: string;
  coverUrl: string | null;
  teacherName: string | null;
  monitorId: string | null;
  monitorName: string | null;
  lessonCount: number;
  readyLessonCount: number;
  totalDurationSeconds: number;
  acquiredAt: string;
  accessEndsAt: string | null;
}

export interface StudentCourseLesson {
  id: string;
  title: string;
  position: number;
  durationSeconds: number | null;
  video: { status: StudentCourseVideoStatus; hasCaptions: boolean };
}

export interface StudentCourseModule {
  id: string;
  title: string;
  position: number;
  parentId?: string | null;
  lessons: StudentCourseLesson[];
}

export interface StudentCourseDetail extends StudentCourseSummary {
  modules: StudentCourseModule[];
}

export interface StudentPlayback {
  playbackUrl: string;
  captions: Array<{ language: string; label: string; url: string }>;
}

export type StudentCourseMaterialKind = 'IMAGE' | 'SLIDES' | 'PDF';

export interface StudentCourseMaterial {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  kind?: StudentCourseMaterialKind;
  sizeBytes: number;
  downloadUrl?: string | null;
  createdAt: string;
}

export interface PlaybackHeartbeat {
  positionSeconds: number;
  watchedSeconds: number;
  level: '720p' | '360p';
  bufferingMs: number;
}

export class StudentCourseError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message);
    this.name = 'StudentCourseError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const code = payload?.error?.code ?? 'REQUEST_FAILED';
    const message = payload?.error?.message ?? 'Não foi possível carregar seus cursos.';
    throw new StudentCourseError(code, message, response.status);
  }
  const payload = await response.json();
  return payload.data as T;
}

/** Fire-and-forget: nunca lança nem bloqueia o player. */
function sendHeartbeat(courseId: string, lessonId: string, body: PlaybackHeartbeat) {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('mm_access_token') : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    void fetch(`${API_URL}/api/v1/student/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/playback/heartbeat`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers,
      body: JSON.stringify(body),
    }).catch(() => undefined);
  } catch {
    /* observabilidade não pode quebrar o player */
  }
}

export const StudentCourseService = {
  heartbeat: sendHeartbeat,
  list: () => request<StudentCourseSummary[]>('/api/v1/student/courses'),
  get: (courseId: string) => request<StudentCourseDetail>(`/api/v1/student/courses/${encodeURIComponent(courseId)}`),
  playback: (courseId: string, lessonId: string) => request<StudentPlayback>(`/api/v1/student/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/playback`),
  listMaterials: (courseId: string, signal?: AbortSignal) =>
    request<StudentCourseMaterial[]>(`/api/v1/student/courses/${encodeURIComponent(courseId)}/materials`, signal ? { signal } : undefined),
  materialDownloadHref: (courseId: string, materialId: string, downloadUrl?: string | null) => {
    if (downloadUrl && /^https?:\/\//i.test(downloadUrl)) return downloadUrl;
    if (downloadUrl && downloadUrl.startsWith('/')) return `${API_URL}${downloadUrl}`;
    return `${API_URL}/api/v1/student/courses/${encodeURIComponent(courseId)}/materials/${encodeURIComponent(materialId)}/download`;
  },
  downloadMaterial: async (courseId: string, material: Pick<StudentCourseMaterial, 'id' | 'fileName' | 'downloadUrl'>): Promise<void> => {
    const url = StudentCourseService.materialDownloadHref(courseId, material.id, material.downloadUrl);
    const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const code = payload?.error?.code ?? 'MATERIAL_DOWNLOAD_FAILED';
      const message = payload?.error?.message ?? 'Não foi possível baixar o material. Tente novamente.';
      throw new StudentCourseError(code, message, response.status);
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = material.fileName || 'material';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  },
};
