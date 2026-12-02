import { TeacherSessionError } from './TeacherSessionError';

export type CourseVideoStatus = 'NONE' | 'UPLOADING' | 'PROCESSING' | 'READY' | 'FAILED';
export type CourseStatus = 'DRAFT' | 'PUBLISHED';

export interface CourseLesson {
  id: string;
  title: string;
  position: number;
  durationSeconds?: number | null;
  video: {
    status: CourseVideoStatus;
    progressPercent?: number | null;
    fileName?: string | null;
    sizeBytes?: number | null;
    failureStage?: 'UPLOAD' | 'PROCESSING' | null;
    failureReason?: string | null;
    hasCaptions: boolean;
  };
}

export interface CourseModule {
  id: string;
  title: string;
  position: number;
  parentId?: string | null;
  lessons: CourseLesson[];
}

export interface CoursePending {
  code: string;
  message: string;
  lessonId?: string | null;
  moduleId?: string | null;
}

export interface CourseSummary {
  id: string;
  title: string;
  status: CourseStatus;
  hidden?: boolean;
  coverUrl?: string | null;
  monitorId?: string | null;
  monitorName?: string | null;
  moduleCount: number;
  lessonCount: number;
  readyLessonCount: number;
  pendingCount: number;
  updatedAt: string;
}

export interface CourseDetail extends CourseSummary {
  description: string;
  priceCents?: number | null;
  modules: CourseModule[];
  readiness: { canPublish: boolean; pending: CoursePending[] };
}

export interface CourseOfferPreview {
  courseCents: number;
  teacherCents: number;
  commissionCents: number;
  monitorPlatformCents: number;
  studentTotalCents: number;
  maxInstallments: number;
}

export interface CourseLessonPreview {
  playbackUrl: string;
  captions: { language: string; label: string; url: string }[];
}

export interface CourseVideoUploadSession {
  uploadId: string;
  uploadUrl: string;
  method?: 'PUT';
  headers?: Record<string, string>;
}

export type CourseMaterialKind = 'IMAGE' | 'SLIDES' | 'PDF';

export interface CourseMaterial {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  kind?: CourseMaterialKind;
  sizeBytes: number;
  downloadUrl?: string | null;
  createdAt: string;
}

export class TeacherCourseApiError extends Error {
  status: number;
  code?: string;
  pending?: CoursePending[];

  constructor(message: string, status: number, code?: string, pending?: CoursePending[]) {
    super(message);
    this.name = 'TeacherCourseApiError';
    this.status = status;
    this.code = code;
    this.pending = pending;
  }
}

const baseUrl = () => process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';
const root = () => `${baseUrl()}/api/v1/teachers/me/courses`;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const response = await fetch(`${root()}${path}`, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      ...(init.body && !isForm ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (response.status === 401) throw new TeacherSessionError();
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new TeacherCourseApiError(
      body?.error?.message || body?.message || 'Não foi possível concluir a operação.',
      response.status,
      body?.error?.code,
      body?.error?.details?.pending,
    );
  }
  if (response.status === 204) return undefined as T;
  const body = await response.json();
  return (body?.data ?? body) as T;
}

const json = (value: unknown) => JSON.stringify(value);
const enc = encodeURIComponent;

export const TeacherCourseService = {
  list: () => request<CourseSummary[]>('/'),
  setVisibility: (id: string, hidden: boolean) => request<{ hidden: boolean }>(`/${enc(id)}/visibility`, { method: 'PATCH', body: json({ hidden }) }),
  create: (input: { title: string; description?: string }) =>
    request<CourseDetail>('/', { method: 'POST', body: json(input) }),
  get: (id: string) => request<CourseDetail>(`/${enc(id)}`),
  update: (id: string, input: { title?: string; description?: string; monitorId?: string | null; priceCents?: number }) =>
    request<CourseDetail>(`/${enc(id)}`, { method: 'PATCH', body: json(input) }),
  uploadCover: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<CourseDetail>(`/${enc(id)}/cover`, { method: 'POST', body: form });
  },
  createModule: (id: string, title: string) =>
    request<CourseDetail>(`/${enc(id)}/modules`, { method: 'POST', body: json({ title }) }),
  updateModule: (id: string, moduleId: string, title: string) =>
    request<CourseDetail>(`/${enc(id)}/modules/${enc(moduleId)}`, { method: 'PATCH', body: json({ title }) }),
  updateModuleTree: (id: string, modules: Array<{ id: string; parentId: string | null }>) =>
    request<CourseDetail>(`/${enc(id)}/modules/tree`, { method: 'PUT', body: json({ modules }) }),
  reorderModules: (id: string, moduleIds: string[]) =>
    request<CourseDetail>(`/${enc(id)}/modules/order`, { method: 'PUT', body: json({ moduleIds }) }),
  createLesson: (id: string, moduleId: string, title: string) =>
    request<CourseDetail>(`/${enc(id)}/modules/${enc(moduleId)}/lessons`, { method: 'POST', body: json({ title }) }),
  updateLesson: (id: string, lessonId: string, title: string) =>
    request<CourseDetail>(`/${enc(id)}/lessons/${enc(lessonId)}`, { method: 'PATCH', body: json({ title }) }),
  reorderLessons: (id: string, moduleId: string, lessonIds: string[]) =>
    request<CourseDetail>(`/${enc(id)}/modules/${enc(moduleId)}/lessons/order`, {
      method: 'PUT',
      body: json({ lessonIds }),
    }),
  createVideoUpload: (id: string, lessonId: string, file: { name: string; size: number; type: string }) =>
    request<CourseVideoUploadSession>(`/${enc(id)}/lessons/${enc(lessonId)}/video-uploads`, {
      method: 'POST',
      body: json({ fileName: file.name, sizeBytes: file.size, contentType: file.type }),
    }),
  completeVideoUpload: (id: string, lessonId: string, uploadId: string) =>
    request<CourseDetail>(`/${enc(id)}/lessons/${enc(lessonId)}/video-uploads/${enc(uploadId)}/complete`, {
      method: 'POST',
    }),
  retryVideoProcessing: (id: string, lessonId: string) =>
    request<CourseDetail>(`/${enc(id)}/lessons/${enc(lessonId)}/video/retry`, { method: 'POST' }),
  getLessonPreview: (id: string, lessonId: string) =>
    request<CourseLessonPreview>(`/${enc(id)}/lessons/${enc(lessonId)}/preview`),
  getOfferPreview: (id: string) => request<CourseOfferPreview>(`/${enc(id)}/offer-preview`),
  publish: (id: string) => request<CourseDetail>(`/${enc(id)}/publish`, { method: 'POST' }),
  listMaterials: (id: string) => request<CourseMaterial[]>(`/${enc(id)}/materials`),
  deleteMaterial: (id: string, materialId: string) =>
    request<void>(`/${enc(id)}/materials/${enc(materialId)}`, { method: 'DELETE' }),
  materialDownloadHref: (id: string, materialId: string, downloadUrl?: string | null) => {
    if (downloadUrl && /^https?:\/\//i.test(downloadUrl)) return downloadUrl;
    if (downloadUrl && downloadUrl.startsWith('/')) return `${baseUrl()}${downloadUrl}`;
    return `${root()}/${enc(id)}/materials/${enc(materialId)}/download`;
  },

  /**
   * Envia material complementar (imagem, slide ou PDF) via multipart com progresso real do navegador.
   * Nunca simula sucesso: só resolve em resposta 2xx do servidor.
   */
  uploadMaterial(
    id: string,
    file: File,
    title: string,
    onProgress: (percent: number) => void,
  ): Promise<CourseMaterial> {
    const form = new FormData();
    if (title.trim()) form.append('title', title.trim());
    form.append('file', file);
    return new Promise<CourseMaterial>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${root()}/${enc(id)}/materials`);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (xhr.status === 401) {
          reject(new TeacherSessionError());
          return;
        }
        let parsed: { data?: CourseMaterial; error?: { message?: string; code?: string }; message?: string } | null = null;
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          parsed = null;
        }
        if (xhr.status >= 200 && xhr.status < 300 && parsed) {
          resolve((parsed.data ?? parsed) as CourseMaterial);
          return;
        }
        reject(
          new TeacherCourseApiError(
            parsed?.error?.message || parsed?.message || `Não foi possível enviar o material (código ${xhr.status}).`,
            xhr.status,
            parsed?.error?.code,
          ),
        );
      };
      xhr.onerror = () => reject(new Error('Falha de rede ao enviar o material.'));
      xhr.onabort = () => reject(new Error('O envio do material foi cancelado.'));
      xhr.send(form);
    });
  },

  /**
   * Envia o arquivo para a URL assinada devolvida pela API, informando o progresso real do navegador,
   * e só então confirma o envio. Rejeita com Error em falha de rede ou resposta não 2xx.
   */
  async uploadLessonVideo(
    id: string,
    lessonId: string,
    file: File,
    onProgress: (percent: number) => void,
  ): Promise<CourseDetail> {
    const session = await TeacherCourseService.createVideoUpload(id, lessonId, file);
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(session.method ?? 'PUT', session.uploadUrl);
      Object.entries(session.headers ?? {}).forEach(([key, value]) => xhr.setRequestHeader(key, value));
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      };
      xhr.onload = () =>
        xhr.status >= 200 && xhr.status < 300
          ? resolve()
          : reject(new Error(`O envio foi recusado (código ${xhr.status}).`));
      xhr.onerror = () => reject(new Error('A conexão foi interrompida durante o envio.'));
      xhr.onabort = () => reject(new Error('O envio foi cancelado.'));
      xhr.send(file);
    });
    return TeacherCourseService.completeVideoUpload(id, lessonId, session.uploadId);
  },
};

export function formatBRL(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
  const next = items.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function lessonNeedsAttention(lesson: CourseLesson): boolean {
  return lesson.video.status !== 'READY';
}

export function formatDuration(seconds?: number | null): string {
  if (!seconds || seconds <= 0) return '';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** Converte "1.000,00" / "1000" / "1000.5" em centavos inteiros; null se inválido. */
export function parsePriceToCents(raw: string): number | null {
  const cleaned = raw.replace(/[^\d,.]/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',') ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}
