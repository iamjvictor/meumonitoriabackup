'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  Presentation,
  RefreshCw,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { Badge, Button, FieldInput } from '@/components/ui';
import { TeacherSessionError } from '../../services/TeacherSessionError';
import {
  TeacherCourseService,
  type CourseMaterial,
  type CourseMaterialKind,
} from '../../services/TeacherCourseService';

const MAX_BYTES = 50 * 1024 * 1024;
const ACCEPTED_EXT = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.ppt', '.pptx', '.odp'];
const ACCEPT_ATTR =
  '.pdf,application/pdf,.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp,.ppt,.pptx,.odp,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.oasis.opendocument.presentation';

function detectKind(fileName: string, mimeType: string, explicit?: CourseMaterialKind): CourseMaterialKind {
  if (explicit) return explicit;
  const lower = fileName.toLowerCase();
  if (mimeType.startsWith('image/') || /\.(png|jpe?g|webp)$/.test(lower)) return 'IMAGE';
  if (mimeType.includes('presentation') || mimeType.includes('powerpoint') || /\.(pptx?|odp)$/.test(lower)) {
    return 'SLIDES';
  }
  return 'PDF';
}

function isSupportedFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return ACCEPTED_EXT.some((ext) => lower.endsWith(ext));
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof TeacherSessionError) return 'Sua sessão expirou. Entre novamente para gerenciar materiais.';
  return error instanceof Error && error.message ? error.message : fallback;
}

function CategoryIcon({ kind }: { kind: CourseMaterialKind }) {
  if (kind === 'IMAGE') return <ImageIcon className="h-4 w-4 text-[#76D69B]" aria-hidden="true" />;
  if (kind === 'SLIDES') return <Presentation className="h-4 w-4 text-[#76D69B]" aria-hidden="true" />;
  return <FileText className="h-4 w-4 text-[#76D69B]" aria-hidden="true" />;
}

function kindLabel(kind: CourseMaterialKind): string {
  if (kind === 'IMAGE') return 'Imagem';
  if (kind === 'SLIDES') return 'Slides';
  return 'PDF';
}

export function CourseMaterialsTab({ courseId }: { courseId: string }) {
  const [materials, setMaterials] = useState<CourseMaterial[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<number>(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<CourseMaterial | null>(null);
  const [removing, setRemoving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setMaterials(await TeacherCourseService.listMaterials(courseId));
    } catch (error) {
      setMaterials(null);
      setLoadError(errMsg(error, 'Não foi possível carregar os materiais do curso.'));
    }
  }, [courseId]);

  useEffect(() => {
    let active = true;
    TeacherCourseService.listMaterials(courseId)
      .then((data) => active && setMaterials(data))
      .catch((error) => active && setLoadError(errMsg(error, 'Não foi possível carregar os materiais do curso.')));
    return () => {
      active = false;
    };
  }, [courseId]);

  useEffect(() => {
    if (!pendingRemoval) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !removing) setPendingRemoval(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [pendingRemoval, removing]);

  const handlePick = (file: File | null) => {
    setActionError(null);
    setNotice(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!isSupportedFile(file)) {
      setSelectedFile(null);
      setActionError('Formato não suportado. Envie imagens (PNG, JPG, WebP), slides (PPT, PPTX, ODP) ou PDF.');
      return;
    }
    if (file.size > MAX_BYTES) {
      setSelectedFile(null);
      setActionError('O arquivo deve ter no máximo 50 MB.');
      return;
    }
    setSelectedFile(file);
  };

  const handleUpload = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedFile || uploading) return;
    setUploading(true);
    setProgress(0);
    setActionError(null);
    setNotice(null);
    try {
      const created = await TeacherCourseService.uploadMaterial(courseId, selectedFile, title, setProgress);
      setMaterials((current) => [created, ...(current ?? [])]);
      setSelectedFile(null);
      setTitle('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      setNotice(`Material “${created.title}” enviado para os alunos.`);
    } catch (error) {
      setActionError(errMsg(error, 'Não foi possível enviar o material.'));
    } finally {
      setUploading(false);
    }
  };

  const confirmRemove = async () => {
    if (!pendingRemoval || removing) return;
    setRemoving(true);
    setActionError(null);
    setNotice(null);
    try {
      await TeacherCourseService.deleteMaterial(courseId, pendingRemoval.id);
      setMaterials((current) => (current ?? []).filter((item) => item.id !== pendingRemoval.id));
      setNotice(`Material “${pendingRemoval.title}” removido.`);
      setPendingRemoval(null);
    } catch (error) {
      setActionError(errMsg(error, 'Não foi possível remover o material.'));
      setPendingRemoval(null);
    } finally {
      setRemoving(false);
    }
  };

  const loading = materials === null && !loadError;

  return (
    <div className="grid gap-4 lg:grid-cols-[380px_minmax(0,1fr)]">
      {/* Left: Light Liquid Glass Upload Panel */}
      <section
        aria-label="Enviar material do curso"
        className="flex flex-col gap-4 rounded-[24px] border border-white/75 bg-gradient-to-br from-[#FFFDF8]/72 to-[#F2E9DA]/56 p-5 text-[#2C1E16] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.82),0_20px_44px_rgba(8,22,14,0.22)] backdrop-blur-2xl"
      >
        <div>
          <p className="flex items-center gap-1.5 text-[10.5px] font-extrabold uppercase tracking-[0.11em] text-[#2E5B37]">
            <UploadCloud className="h-3.5 w-3.5" aria-hidden="true" /> Materiais para os alunos
          </p>
          <h2 className="mt-1 font-heading text-lg font-extrabold text-[#132E20]">Adicionar arquivo</h2>
          <p className="mt-1 text-xs leading-relaxed text-[#5A4233]">
            Envie <strong>imagens</strong> (PNG, JPG, WebP), <strong>slides</strong> (PPT, PPTX, ODP) ou{' '}
            <strong>PDFs</strong> de até 50 MB para complementar as videoaulas.
          </p>
        </div>

        <form onSubmit={handleUpload} className="space-y-3" noValidate>
          <div>
            <label htmlFor="course-material-title" className="mb-1 block text-xs font-bold text-[#3E2B20]">
              Título do material <span className="font-normal text-[#7D6352]">(opcional)</span>
            </label>
            <FieldInput
              id="course-material-title"
              value={title}
              maxLength={160}
              disabled={uploading}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Ex.: Slides de Citologia ou Mapa Mental"
            />
          </div>

          <div>
            <label htmlFor="course-material-file" className="mb-1 block text-xs font-bold text-[#3E2B20]">
              Arquivo (imagem, slide ou PDF)
            </label>
            <input
              ref={fileInputRef}
              id="course-material-file"
              type="file"
              accept={ACCEPT_ATTR}
              disabled={uploading}
              onChange={(event) => handlePick(event.target.files?.[0] ?? null)}
              className="block min-h-11 w-full rounded-xl border border-[#3E2B20]/20 bg-white/90 px-2.5 py-2 text-xs text-[#2C1E16] file:mr-3 file:min-h-8 file:rounded-lg file:border file:border-[#2E5B37]/25 file:bg-[#E8F3EC] file:px-3 file:text-xs file:font-bold file:text-[#132E20] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37]"
            />
            {selectedFile && (
              <p className="mt-1.5 text-xs font-semibold text-[#2E5B37] tabular-nums">
                Selecionado: {selectedFile.name} ({formatSize(selectedFile.size)})
              </p>
            )}
          </div>

          {uploading && (
            <div className="space-y-1.5 rounded-xl border border-[#2E5B37]/20 bg-[#F8F5EE] p-3">
              <div className="flex items-center justify-between text-xs font-bold text-[#132E20] tabular-nums">
                <span>Enviando material...</span>
                <span>{progress}%</span>
              </div>
              <div
                role="progressbar"
                aria-label="Progresso do envio do material"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                className="h-2 overflow-hidden rounded-full bg-[#132E20]/15"
              >
                <div
                  className="h-full rounded-full bg-[#2E5B37] transition-[width] motion-reduce:transition-none"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          )}

          {actionError && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-[#B42318]/30 bg-[#FEE4E2] px-3 py-2 text-xs font-semibold text-[#912018]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{actionError}</span>
            </p>
          )}

          {notice && (
            <p
              role="status"
              className="rounded-xl border border-[#2E5B37]/30 bg-[#E8F3EC] px-3 py-2 text-xs font-semibold text-[#1B4332]"
            >
              {notice}
            </p>
          )}

          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={!selectedFile || uploading}
            className="w-full"
          >
            {uploading ? (
              <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <UploadCloud className="h-4 w-4" aria-hidden="true" />
            )}
            {uploading ? `Enviando ${progress}%` : 'Enviar material'}
          </Button>
        </form>
      </section>

      {/* Right: Deep Emerald Liquid Glass List Panel */}
      <section
        aria-label="Lista de materiais do curso"
        className="flex min-w-0 flex-col gap-4 rounded-[24px] border border-white/25 bg-gradient-to-br from-[#0D2418]/88 to-[#091911]/94 p-5 text-[#F5F1E8] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.22),0_24px_48px_rgba(6,18,12,0.42)] backdrop-blur-2xl sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[10.5px] font-extrabold uppercase tracking-[0.11em] text-[#76D69B]">
              Biblioteca do aluno
            </p>
            <h2 className="mt-0.5 font-heading text-lg font-extrabold text-white">Materiais disponíveis</h2>
          </div>
          <div className="flex items-center gap-2">
            {materials !== null && (
              <Badge variant="highlight" className="tabular-nums">
                {materials.length} {materials.length === 1 ? 'arquivo' : 'arquivos'}
              </Badge>
            )}
            <Button variant="onDark" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Atualizar
            </Button>
          </div>
        </div>

        {loading && (
          <div role="status" className="flex items-center gap-2.5 py-8 text-sm font-semibold text-[#D2E8DA]">
            <LoaderCircle className="h-5 w-5 animate-spin text-[#76D69B] motion-reduce:animate-none" aria-hidden="true" />
            Carregando materiais do curso...
          </div>
        )}

        {loadError && (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-2xl border border-[#FCA5A5]/35 bg-[#B42318]/20 p-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="flex items-start gap-2 text-sm font-semibold text-[#FEE4E2]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {loadError}
            </p>
            <Button variant="onDark" size="sm" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Tentar novamente
            </Button>
          </div>
        )}

        {materials !== null && materials.length === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-white/20 bg-white/[0.04] px-6 py-12 text-center">
            <span className="grid h-12 w-12 place-items-center rounded-2xl border border-[#76D69B]/30 bg-[#76D69B]/15 text-[#76D69B]">
              <FileText className="h-6 w-6" aria-hidden="true" />
            </span>
            <p className="mt-3 font-heading text-base font-extrabold text-white">Nenhum material enviado ainda</p>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-[#F5F1E8]/75">
              Envie imagens, apresentações de slides ou apostilas em PDF no painel ao lado para disponibilizar aos alunos deste curso.
            </p>
          </div>
        )}

        {materials !== null && materials.length > 0 && (
          <ul className="space-y-2.5" aria-label="Arquivos enviados para o curso">
            {materials.map((item) => {
              const kind = detectKind(item.fileName, item.mimeType, item.kind);
              return (
                <li
                  key={item.id}
                  className="flex flex-col gap-3 rounded-2xl border border-white/15 bg-white/[0.06] p-3.5 sm:flex-row sm:items-center"
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-[#76D69B]/30 bg-[#76D69B]/15">
                    <CategoryIcon kind={kind} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-extrabold text-white">{item.title}</p>
                      <span className="rounded-full border border-[#76D69B]/35 bg-[#76D69B]/15 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-[#76D69B]">
                        {kindLabel(kind)}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[#F5F1E8]/70 tabular-nums">
                      {item.fileName} · {formatSize(item.sizeBytes)}
                      {item.createdAt ? ` · ${new Date(item.createdAt).toLocaleDateString('pt-BR')}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <a
                      href={TeacherCourseService.materialDownloadHref(courseId, item.id, item.downloadUrl)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-white/20 bg-white/10 px-3 text-xs font-bold text-[#F5F1E8] transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#76D69B]"
                    >
                      Abrir <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    </a>
                    <button
                      type="button"
                      onClick={() => setPendingRemoval(item)}
                      aria-label={`Remover material ${item.title}`}
                      className="inline-flex min-h-10 min-w-10 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[#FCA5A5]/30 bg-[#B42318]/20 px-3 text-xs font-bold text-[#FEE4E2] transition-colors hover:bg-[#B42318]/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FCA5A5]"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      <span className="sm:hidden">Remover</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Beige with Brown Text Confirmation Modal */}
      {pendingRemoval && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1510]/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="course-remove-material-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !removing) setPendingRemoval(null);
          }}
        >
          <div className="w-full max-w-md rounded-[22px] border border-[#3E2B20]/25 bg-gradient-to-b from-[#F5EFE4] to-[#ECE1CE] p-6 text-[#2C1E16] shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <h3 id="course-remove-material-title" className="font-heading text-lg font-extrabold text-[#2C1E16]">
                Remover material?
              </h3>
              <button
                type="button"
                aria-label="Fechar"
                disabled={removing}
                onClick={() => setPendingRemoval(null)}
                className="grid h-9 w-9 cursor-pointer place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#F8F2E7] text-[#5A4233] hover:bg-[#E5D9C4] hover:text-[#2C1E16]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[#5A4233]">
              <strong className="text-[#2C1E16]">{pendingRemoval.title}</strong> será removido e deixará de ficar disponível para os alunos deste curso.
            </p>
            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="secondary"
                size="md"
                disabled={removing}
                onClick={() => setPendingRemoval(null)}
                className="border-[#3E2B20]/25 bg-[#F8F2E7] text-[#3E2B20] hover:bg-[#E5D9C4]"
              >
                Cancelar
              </Button>
              <Button variant="danger" size="md" disabled={removing} onClick={() => void confirmRemove()}>
                {removing ? (
                  <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                )}
                {removing ? 'Removendo...' : 'Remover material'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
