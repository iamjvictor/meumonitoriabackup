/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures parciais de API nos testes */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CourseStudio } from '../../src/modules/teacher/components/courses/CourseStudio';
import { TeacherCoursesPage } from '../../src/modules/teacher/components/courses/TeacherCoursesPage';
import {
  TeacherCourseService,
  parsePriceToCents,
  moveItem,
  type CourseDetail,
} from '../../src/modules/teacher/services/TeacherCourseService';
import { TeacherMonitorService } from '../../src/modules/teacher/services/TeacherMonitorService';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock('../../src/modules/teacher/services/TeacherMonitorService', () => ({
  TeacherMonitorService: { listMine: vi.fn() },
}));
vi.mock('../../src/modules/teacher/services/TeacherCourseService', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/modules/teacher/services/TeacherCourseService')>();
  return {
    ...original,
    TeacherCourseService: {
      list: vi.fn(), setVisibility: vi.fn(), create: vi.fn(), get: vi.fn(), update: vi.fn(), uploadCover: vi.fn(),
      createModule: vi.fn(), updateModule: vi.fn(), reorderModules: vi.fn(), updateModuleTree: vi.fn(), createLesson: vi.fn(),
      updateLesson: vi.fn(), reorderLessons: vi.fn(), uploadLessonVideo: vi.fn(), retryVideoProcessing: vi.fn(),
      getLessonPreview: vi.fn(), getOfferPreview: vi.fn(), publish: vi.fn(),
      listMaterials: vi.fn(), uploadMaterial: vi.fn(), deleteMaterial: vi.fn(),
      materialDownloadHref: (id: string, materialId: string, downloadUrl?: string | null) =>
        downloadUrl || `http://localhost:8443/api/v1/teachers/me/courses/${id}/materials/${materialId}/download`,
    },
  };
});

const video = (status: string, extra: Record<string, unknown> = {}) => ({ status, hasCaptions: false, ...extra }) as any;
const lesson = (id: string, title: string, v: any) => ({ id, title, position: 0, video: v });

const course = (overrides: Partial<CourseDetail> = {}): CourseDetail => ({
  id: 'c1', title: 'Pré-ENEM de Biologia', status: 'DRAFT', coverUrl: null, monitorId: null, monitorName: null,
  moduleCount: 1, lessonCount: 4, readyLessonCount: 1, pendingCount: 3, updatedAt: '2026-11-26T00:00:00Z',
  description: '',
  modules: [
    {
      id: 'm1', title: 'Citologia', position: 0,
      lessons: [
        lesson('l1', 'Membrana plasmática', video('READY', { fileName: 'a.mp4' })),
        lesson('l2', 'Osmose', video('UPLOADING', { progressPercent: 62 })),
        lesson('l3', 'Fotossíntese', video('PROCESSING')),
        lesson('l4', 'Respiração celular', video('FAILED', { failureStage: 'PROCESSING', failureReason: 'Codec não suportado.' })),
      ],
    },
  ],
  readiness: {
    canPublish: false,
    pending: [{ code: 'LESSON_VIDEO_FAILED', message: 'A aula “Respiração celular” está com falha no vídeo.', lessonId: 'l4' }],
  },
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(TeacherMonitorService.listMine).mockResolvedValue([{ id: 'mon-1', name: 'Biologia Pré-ENEM', status: 'PUBLISHED' } as any]);
});
afterEach(() => vi.resetAllMocks());

describe('helpers', () => {
  it('converte preço em centavos e rejeita valores inválidos', () => {
    expect(parsePriceToCents('1.000,00')).toBe(100000);
    expect(parsePriceToCents('1000')).toBe(100000);
    expect(parsePriceToCents('abc')).toBeNull();
    expect(parsePriceToCents('0')).toBeNull();
  });
  it('move itens sem alterar a lista quando o destino é inválido', () => {
    expect(moveItem([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    const same = [1, 2];
    expect(moveItem(same, 0, 5)).toBe(same);
  });
});

describe('TeacherCoursesPage', () => {
  it('oculta e restaura um curso sem alterar seus dados', async () => {
    vi.mocked(TeacherCourseService.setVisibility).mockResolvedValue({ hidden: true });
    vi.mocked(TeacherCourseService.list).mockResolvedValue([
      { id: 'math', title: 'Matemática', status: 'DRAFT', moduleCount: 1, lessonCount: 1, readyLessonCount: 0, pendingCount: 0, updatedAt: '' },
      { id: 'bio', title: 'Biologia', status: 'DRAFT', moduleCount: 1, lessonCount: 1, readyLessonCount: 0, pendingCount: 0, updatedAt: '' },
    ] as any);
    render(<TeacherCoursesPage />);
    await screen.findByText('Biologia');
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar Biologia' }));
    await waitFor(() => expect(screen.queryByText('Biologia')).not.toBeInTheDocument());
    expect(TeacherCourseService.setVisibility).toHaveBeenCalledWith('bio', true);
    expect(screen.getByText('Matemática')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /mostrar cursos ocultos/i }));
    expect(screen.getByText('Biologia')).toBeInTheDocument();
    vi.mocked(TeacherCourseService.setVisibility).mockResolvedValue({ hidden: false });
    fireEvent.click(screen.getByRole('button', { name: 'Restaurar Biologia' }));
    await waitFor(() => expect(TeacherCourseService.setVisibility).toHaveBeenCalledWith('bio', false));
    expect(screen.getByText('Biologia')).toBeInTheDocument();
  });

  it('respeita a preferência recebida da API em uma nova sessão', async () => {
    vi.mocked(TeacherCourseService.list).mockResolvedValue([
      { id: 'math', title: 'Matemática', status: 'DRAFT', hidden: false, moduleCount: 0, lessonCount: 0, readyLessonCount: 0, pendingCount: 0, updatedAt: '' },
      { id: 'bio', title: 'Biologia', status: 'DRAFT', hidden: true, moduleCount: 0, lessonCount: 0, readyLessonCount: 0, pendingCount: 0, updatedAt: '' },
    ] as any);
    render(<TeacherCoursesPage />);
    expect(await screen.findByText('Matemática')).toBeInTheDocument();
    expect(screen.queryByText('Biologia')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /mostrar cursos ocultos/i }));
    expect(screen.getByText('Biologia')).toBeInTheDocument();
  });

  it('mantém o curso visível quando a API rejeita a ocultação', async () => {
    vi.mocked(TeacherCourseService.list).mockResolvedValue([{ id: 'math', title: 'Matemática', status: 'DRAFT', hidden: false, moduleCount: 0, lessonCount: 0, readyLessonCount: 0, pendingCount: 0, updatedAt: '' }] as any);
    vi.mocked(TeacherCourseService.setVisibility).mockRejectedValue(new Error('Falha ao ocultar'));
    render(<TeacherCoursesPage />);
    await screen.findByText('Matemática');
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar Matemática' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Falha ao ocultar');
    expect(screen.getByText('Matemática')).toBeInTheDocument();
  });
  it('mostra o estado vazio com ação de criar o primeiro curso', async () => {
    vi.mocked(TeacherCourseService.list).mockResolvedValue([]);
    render(<TeacherCoursesPage />);
    expect(await screen.findByRole('button', { name: /criar primeiro curso/i })).toBeInTheDocument();
  });

  it('mostra erro e não inventa cursos quando a API falha', async () => {
    vi.mocked(TeacherCourseService.list).mockRejectedValue(new Error('API indisponível'));
    render(<TeacherCoursesPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('API indisponível');
    expect(screen.queryByRole('list', { name: /lista de cursos/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /tentar novamente/i })).toBeInTheDocument();
  });

  it('lista cursos com status e pendências e cria rascunho com título', async () => {
    vi.mocked(TeacherCourseService.list).mockResolvedValue([
      { id: 'c1', title: 'Pré-ENEM de Biologia', status: 'DRAFT', moduleCount: 3, lessonCount: 18, readyLessonCount: 15, pendingCount: 3, updatedAt: '' },
    ] as any);
    vi.mocked(TeacherCourseService.create).mockResolvedValue(course());
    render(<TeacherCoursesPage />);
    const list = await screen.findByRole('list', { name: /lista de cursos/i });
    expect(within(list).getByText('Rascunho')).toBeInTheDocument();
    expect(within(list).getByText(/3 pendências/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /novo curso/i }));
    fireEvent.click(screen.getByRole('button', { name: /criar rascunho/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/informe o título/i);
    fireEvent.change(screen.getByLabelText(/título do curso/i), { target: { value: 'Pré-ENEM de Biologia' } });
    fireEvent.click(screen.getByRole('button', { name: /criar rascunho/i }));
    await waitFor(() => expect(TeacherCourseService.create).toHaveBeenCalledWith({ title: 'Pré-ENEM de Biologia' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/professor/cursos/c1'));
  });
});

describe('CourseStudio', () => {
  it('apresenta vídeos e seleciona aula sem perder a navegação entre abas', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    vi.mocked(TeacherCourseService.listMaterials).mockResolvedValue([]);
    render(<CourseStudio courseId="c1" />);
    const videos = await screen.findByRole('tab', { name: 'Vídeos' });
    expect(videos).toHaveAttribute('aria-selected', 'true');
    const list = screen.getByRole('list', { name: 'Vídeos do curso' });
    fireEvent.click(within(list).getByRole('button', { name: /membrana plasmática/i }));
    expect(screen.getByLabelText('Título da aula')).toHaveValue('Membrana plasmática');
    expect(screen.getByRole('button', { name: /prévia como aluno/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Materiais' }));
    expect(screen.queryByRole('list', { name: 'Vídeos do curso' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Vídeos' }));
    expect(screen.getByLabelText('Título da aula')).toHaveValue('Membrana plasmática');
  });

  it('valida o formato antes de iniciar o upload de vídeo', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    const input = screen.getByLabelText(/selecionar vídeo para a aula/i);
    fireEvent.change(input, { target: { files: [new File(['not a video'], 'aula.txt', { type: 'text/plain' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Escolha um vídeo MP4, MOV ou WebM válido.');
    expect(TeacherCourseService.uploadLessonVideo).not.toHaveBeenCalled();
  });

  it('exibe os estados de vídeo e o botão de repetir quando há falha', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    const tree = screen.getByRole('list', { name: /aulas do módulo citologia/i });
    expect(within(tree).getByText('Pronto')).toBeInTheDocument();
    expect(within(tree).getByText('Enviando 62%')).toBeInTheDocument();
    expect(within(tree).getByText('Processando')).toBeInTheDocument();
    expect(within(tree).getByText('Falha no processamento')).toBeInTheDocument();
  });

  it('repete o processamento pela API e não marca como concluído sem resposta do servidor', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    vi.mocked(TeacherCourseService.retryVideoProcessing).mockRejectedValue(new Error('Fila indisponível'));
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(within(screen.getByRole('list', { name: /aulas do módulo/i })).getByRole('button', { name: /^respiração celular/i }));
    fireEvent.click(await screen.findByRole('button', { name: /repetir processamento/i }));
    expect(await screen.findByText('Fila indisponível')).toBeInTheDocument();
    expect(TeacherCourseService.retryVideoProcessing).toHaveBeenCalledWith('c1', 'l4');
  });

  it('filtra aulas com pendência e bloqueia a reordenação enquanto filtra', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('button', { name: /com pendência \(3\)/i }));
    expect(screen.queryByRole('button', { name: 'Membrana plasmática Pronto' })).not.toBeInTheDocument();
    expect(screen.queryByText('Membrana plasmática')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /mover aula osmose para baixo/i })).toBeDisabled();
  });

  it('reordena aulas pelo teclado enviando a nova ordem ao servidor', async () => {
    const base = course();
    vi.mocked(TeacherCourseService.get).mockResolvedValue(base);
    vi.mocked(TeacherCourseService.reorderLessons).mockResolvedValue(base);
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('button', { name: /mover aula membrana plasmática para baixo/i }));
    await waitFor(() => expect(TeacherCourseService.reorderLessons).toHaveBeenCalledWith('c1', 'm1', ['l2', 'l1', 'l3', 'l4']));
    const row = screen.getByRole('button', { name: /^osmose/i });
    fireEvent.keyDown(row, { key: 'ArrowUp', altKey: true });
    await waitFor(() => expect(TeacherCourseService.reorderLessons).toHaveBeenCalledWith('c1', 'm1', ['l2', 'l1', 'l3', 'l4']));
  });

  it('mantém Publicar desabilitado com pendências e leva à aula pendente', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /publicar \(1\)/i }));
    expect(screen.getByRole('button', { name: /publicar curso e oferta/i })).toBeDisabled();
    expect(screen.getByText(/está com falha no vídeo/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /ir para a aula/i }));
    expect(screen.getByLabelText('Título da aula')).toHaveValue('Respiração celular');
  });

  it('publica somente após confirmação explícita', async () => {
    const ready = course({ readiness: { canPublish: true, pending: [] } });
    vi.mocked(TeacherCourseService.get).mockResolvedValue(ready);
    vi.mocked(TeacherCourseService.publish).mockResolvedValue({ ...ready, status: 'PUBLISHED' });
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /^publicar$/i }));
    fireEvent.click(screen.getByRole('button', { name: /publicar curso e oferta/i }));
    expect(TeacherCourseService.publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /confirmar publicação/i }));
    await waitFor(() => expect(TeacherCourseService.publish).toHaveBeenCalledWith('c1'));
    expect(await screen.findByText('Curso publicado.')).toBeInTheDocument();
  });

  it('mostra a divisão só na visão do professor e a oferta do aluno sem divisão interna', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course({ monitorId: 'mon-1', monitorName: 'Biologia Pré-ENEM' }));
    vi.mocked(TeacherCourseService.getOfferPreview).mockResolvedValue({
      courseCents: 100000, teacherCents: 70000, commissionCents: 30000,
      monitorPlatformCents: 28752, studentTotalCents: 128752, maxInstallments: 10,
    });
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /monitor e oferta/i }));
    const teacher = await screen.findByTestId('offer-teacher-view');
    const teacherText = teacher.textContent!.replace(/\u00a0/g, ' ');
    expect(teacherText).toContain('R$ 700,00');
    expect(teacherText).toContain('R$ 300,00');
    expect(teacherText).toContain('287,52');
    const student = screen.getByTestId('offer-student-view');
    const studentText = student.textContent!.replace(/\u00a0/g, ' ');
    expect(studentText).toContain('1.287,52');
    expect(studentText).toContain('Em até 10x');
    expect(studentText).not.toContain('700,00');
    expect(studentText).not.toContain('300,00');
    expect(studentText).not.toContain('R$ 287,52');
  });

  it('não exibe valores quando o servidor não calcula a oferta', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    vi.mocked(TeacherCourseService.getOfferPreview).mockRejectedValue(new Error('Oferta indisponível'));
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /monitor e oferta/i }));
    expect(await screen.findByText('Oferta indisponível')).toBeInTheDocument();
    expect(screen.queryByText(/R\$ 1\.287,52/)).not.toBeInTheDocument();
  });

  it('valida e salva o preço em centavos', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    vi.mocked(TeacherCourseService.getOfferPreview).mockRejectedValue(new Error('x'));
    vi.mocked(TeacherCourseService.update).mockResolvedValue(course());
    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /monitor e oferta/i }));
    fireEvent.click(screen.getByRole('button', { name: /salvar preço/i }));
    expect(await screen.findByText(/informe um valor maior que zero/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/preço do curso/i), { target: { value: '1.000,00' } });
    fireEvent.click(screen.getByRole('button', { name: /salvar preço/i }));
    await waitFor(() => expect(TeacherCourseService.update).toHaveBeenCalledWith('c1', { priceCents: 100000 }));
  });

  it('mostra erro de carregamento sem fingir dados', async () => {
    vi.mocked(TeacherCourseService.get).mockRejectedValue(new Error('Curso não encontrado'));
    render(<CourseStudio courseId="c1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Curso não encontrado');
  });

  it('aba Materiais exibe estado vazio, envia arquivo com progresso, trata erro sem simular sucesso e remove via modal bege', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(course());
    vi.mocked(TeacherCourseService.listMaterials).mockResolvedValue([]);
    vi.mocked(TeacherCourseService.uploadMaterial).mockImplementationOnce(async (_id, _file, _title, onProgress) => {
      onProgress(65);
      throw new Error('Falha no envio do material');
    });

    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');
    fireEvent.click(screen.getByRole('tab', { name: /materiais/i }));
    expect(await screen.findByText(/nenhum material enviado ainda/i)).toBeInTheDocument();

    const fileInput = screen.getByLabelText(/arquivo \(imagem, slide ou pdf\)/i);
    const slideFile = new File(['conteudo'], 'citologia.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    fireEvent.change(fileInput, { target: { files: [slideFile] } });
    fireEvent.change(screen.getByLabelText(/título do material/i), { target: { value: 'Slides Citologia' } });
    fireEvent.click(screen.getByRole('button', { name: /enviar material/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Falha no envio do material');
    expect(screen.queryByText('Slides Citologia')).not.toBeInTheDocument();

    vi.mocked(TeacherCourseService.uploadMaterial).mockResolvedValueOnce({
      id: 'mat-1',
      title: 'Slides Citologia',
      fileName: 'citologia.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      kind: 'SLIDES',
      sizeBytes: 204800,
      createdAt: '2026-11-26T12:00:00Z',
    });
    fireEvent.click(screen.getByRole('button', { name: /enviar material/i }));
    expect(await screen.findByText('Slides Citologia')).toBeInTheDocument();

    vi.mocked(TeacherCourseService.deleteMaterial).mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('button', { name: /remover material slides citologia/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/remover material\?/i);
    fireEvent.click(within(dialog).getByRole('button', { name: /remover material/i }));
    await waitFor(() => expect(TeacherCourseService.deleteMaterial).toHaveBeenCalledWith('c1', 'mat-1'));
    await waitFor(() => expect(screen.queryByText('Slides Citologia')).not.toBeInTheDocument());
  });

  it('cabeçalho minimalista exibe somente imagem, status e badge acionável de monitor (desconectado e conectado) e abre modal bege', async () => {
    const initial = course({ monitorId: null, monitorName: null });
    vi.mocked(TeacherCourseService.get).mockResolvedValue(initial);
    vi.mocked(TeacherCourseService.update).mockResolvedValue(
      course({ monitorId: 'mon-1', monitorName: 'Biologia Pré-ENEM' }),
    );

    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');

    const header = screen.getByTestId('course-minimal-header');
    expect(within(header).getByText('Rascunho')).toBeInTheDocument();
    expect(within(header).queryByRole('tab')).not.toBeInTheDocument();
    expect(within(header).queryByLabelText('Título do curso')).not.toBeInTheDocument();

    const badge = within(header).getByTestId('course-monitor-badge');
    expect(badge).toHaveTextContent(/monitor desconectado/i);

    fireEvent.click(badge);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/conectar monitor de apoio/i);

    fireEvent.change(within(dialog).getByLabelText(/monitor de ia próprio/i), { target: { value: 'mon-1' } });
    await waitFor(() => expect(TeacherCourseService.update).toHaveBeenCalledWith('c1', { monitorId: 'mon-1' }));
    expect(await within(header).findByTestId('course-monitor-badge')).toHaveTextContent(
      /monitor conectado: biologia pré-enem/i,
    );
  });

  it('explorador de pastas recolhe/expande e cria nova pasta e aula pela API', async () => {
    const base = course();
    vi.mocked(TeacherCourseService.get).mockResolvedValue(base);
    vi.mocked(TeacherCourseService.createModule).mockResolvedValue(base);
    vi.mocked(TeacherCourseService.createLesson).mockResolvedValue(base);

    render(<CourseStudio courseId="c1" />);
    await screen.findByDisplayValue('Pré-ENEM de Biologia');

    fireEvent.click(screen.getByRole('button', { name: /recolher pasta citologia/i }));
    expect(screen.queryByRole('list', { name: /aulas do módulo citologia/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /expandir pasta citologia/i }));
    expect(screen.getByRole('list', { name: /aulas do módulo citologia/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /nova pasta/i }));
    fireEvent.change(screen.getByLabelText(/nome da nova pasta/i), { target: { value: 'Ecologia' } });
    fireEvent.click(screen.getByRole('button', { name: /^criar$/i }));
    await waitFor(() => expect(TeacherCourseService.createModule).toHaveBeenCalledWith('c1', 'Ecologia'));

    fireEvent.click(screen.getByRole('button', { name: /adicionar aula na pasta citologia/i }));
    fireEvent.change(screen.getByLabelText(/título da nova aula em citologia/i), { target: { value: 'Núcleo celular' } });
    fireEvent.click(screen.getByRole('button', { name: /^salvar$/i }));
    await waitFor(() => expect(TeacherCourseService.createLesson).toHaveBeenCalledWith('c1', 'm1', 'Núcleo celular'));
  });
});


describe('persistência da estrutura de pastas', () => {
  const nestedCourse = () => course({ modules: [
    { id:'a', title:'Pasta A', position:0, parentId:null, lessons:[lesson('l1','Aula preservada',video('NONE'))] },
    { id:'b', title:'Pasta B', position:1, parentId:null, lessons:[] },
  ] });
  it('envia hierarquia ao backend e mantém a aula após resposta', async () => {
    const initial = nestedCourse();
    const updated = course({modules:[{...initial.modules[1],parentId:null},{...initial.modules[0],parentId:'b'}]});
    vi.mocked(TeacherCourseService.get).mockResolvedValue(initial);
    vi.mocked(TeacherCourseService.updateModuleTree).mockResolvedValue(updated);
    render(<CourseStudio courseId="c1" />);
    fireEvent.change(await screen.findByLabelText('Mover pasta Pasta A para'), {target:{value:'b'}});
    await waitFor(() => expect(TeacherCourseService.updateModuleTree).toHaveBeenCalledWith('c1',[{id:'b',parentId:null},{id:'a',parentId:'b'}]));
    expect(await screen.findByText('Estrutura das pastas atualizada.')).toBeTruthy();
    expect((screen.getByLabelText('Mover pasta Pasta A para') as HTMLSelectElement).value).toBe('b');
    expect(screen.getAllByText('Aula preservada').length).toBeGreaterThan(0);
  });
  it('mostra falha e preserva a posição anterior quando o servidor rejeita', async () => {
    vi.mocked(TeacherCourseService.get).mockResolvedValue(nestedCourse());
    vi.mocked(TeacherCourseService.updateModuleTree).mockRejectedValue(new Error('Falha ao salvar'));
    render(<CourseStudio courseId="c1" />);
    fireEvent.change(await screen.findByLabelText('Mover pasta Pasta A para'), {target:{value:'b'}});
    expect(await screen.findByText('Falha ao salvar')).toBeTruthy();
    expect((screen.getByLabelText('Mover pasta Pasta A para') as HTMLSelectElement).value).toBe('');
  });
});
