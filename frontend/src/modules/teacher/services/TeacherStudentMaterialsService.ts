import { TeacherSessionError } from './TeacherSessionError';

export type TeacherStudentMaterial = {
  id: string;
  title: string;
  fileName: string;
  sizeBytes: number;
  createdAt: string;
};

const baseUrl = () => process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';
const url = (monitorId: string) => `${baseUrl()}/api/v1/monitors/${encodeURIComponent(monitorId)}/student-materials`;

async function checked(response: Response) {
  if (response.status === 401) throw new TeacherSessionError();
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message || body?.message || 'Não foi possível concluir a operação.');
  }
  return response;
}

export const TeacherStudentMaterialsService = {
  async list(monitorId: string): Promise<TeacherStudentMaterial[]> {
    const response = await checked(await fetch(url(monitorId), { credentials: 'include', cache: 'no-store' }));
    const body = await response.json();
    return body.data;
  },
  async upload(monitorId: string, file: File, title: string) {
    const form = new FormData();
    if (title.trim()) form.append('title', title.trim());
    form.append('file', file);
    await checked(await fetch(url(monitorId), { method: 'POST', credentials: 'include', body: form }));
  },
  async remove(monitorId: string, materialId: string) {
    await checked(await fetch(`${url(monitorId)}/${encodeURIComponent(materialId)}`, { method: 'DELETE', credentials: 'include' }));
  },
};
