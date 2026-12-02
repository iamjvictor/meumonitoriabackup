'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, LoaderCircle, Plus, Trash2, UploadCloud, X } from 'lucide-react';
import { TeacherStudentMaterialsService, type TeacherStudentMaterial } from '@/modules/teacher/services/TeacherStudentMaterialsService';

const MAX_BYTES = 50 * 1024 * 1024;

function formatSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

export function MonitorStudentMaterialsTab({ monitorId }: { monitorId: string }) {
  const [materials, setMaterials] = useState<TeacherStudentMaterial[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<TeacherStudentMaterial | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    const data = await TeacherStudentMaterialsService.list(monitorId);
    setMaterials(data);
  }, [monitorId]);

  useEffect(() => {
    let cancelled = false;
    TeacherStudentMaterialsService.list(monitorId)
      .then((data) => { if (!cancelled) setMaterials(data); })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : 'Não foi possível carregar os materiais.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [monitorId]);

  function selectFile(next: File | null) {
    setError('');
    setNotice('');
    if (next && (!next.name.toLowerCase().endsWith('.pdf') || (next.type && next.type !== 'application/pdf'))) {
      setFile(null);
      setError('Selecione um arquivo PDF.');
      return;
    }
    if (next && next.size > MAX_BYTES) {
      setFile(null);
      setError('O arquivo deve ter no máximo 50 MB.');
      return;
    }
    setFile(next);
  }

  async function upload() {
    if (!file || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await TeacherStudentMaterialsService.upload(monitorId, file, title);
      setFile(null);
      setTitle('');
      if (inputRef.current) inputRef.current.value = '';
      await reload();
      setNotice('Material disponibilizado para seus alunos.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível enviar o material.');
    } finally { setSaving(false); }
  }

  async function remove(material: TeacherStudentMaterial) {
    setRemoving(material.id);
    setError('');
    setNotice('');
    try {
      await TeacherStudentMaterialsService.remove(monitorId, material.id);
      setMaterials((current) => current.filter((item) => item.id !== material.id));
      setPendingRemoval(null);
      setNotice('Material removido.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível remover o material.');
      setPendingRemoval(null);
    } finally { setRemoving(null); }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <p className="text-xs font-bold uppercase tracking-widest text-emerald-700">Materiais do monitor</p>
        <h2 className="mt-2 text-2xl font-extrabold text-slate-900">Materiais dos alunos</h2>
        <p className="mt-1 text-sm text-slate-500">Disponibilize apostilas e PDFs para os alunos deste monitor baixarem.</p>
      </header>
      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>}
      {notice && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>}
      <section aria-label="Adicionar material" className="rounded-2xl border border-emerald-100 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex items-start gap-3"><span className="rounded-xl bg-emerald-50 p-2.5 text-emerald-700"><UploadCloud className="h-5 w-5" /></span><div><h3 className="font-bold text-slate-900">Adicionar material</h3><p className="mt-0.5 text-sm text-slate-500">PDF de até 50 MB. Arquivos maiores que 5 MB serão compactados automaticamente.</p></div></div>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-slate-700">Título <span className="font-normal text-slate-400">(opcional)</span><input value={title} maxLength={160} onChange={(event) => setTitle(event.target.value)} placeholder="Ex.: Apostila de álgebra" className="mt-1.5 min-h-11 w-full rounded-xl border border-slate-300 px-3 text-sm font-normal outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" /></label>
          <div><label htmlFor="student-material-file" className="block text-sm font-semibold text-slate-700">Arquivo PDF</label><input ref={inputRef} id="student-material-file" type="file" accept=".pdf,application/pdf" onChange={(event) => selectFile(event.target.files?.[0] ?? null)} className="mt-1.5 block min-h-11 w-full rounded-xl border border-slate-300 px-2 py-2 text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-emerald-50 file:px-3 file:py-1 file:font-semibold file:text-emerald-800" /></div>
        </div>
        <button type="button" disabled={!file || saving} onClick={() => void upload()} className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-emerald-800 px-5 text-sm font-bold text-white hover:bg-emerald-900 disabled:cursor-not-allowed disabled:opacity-50">{saving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}{saving ? 'Enviando…' : 'Disponibilizar material'}</button>
      </section>
      <section aria-label="Materiais disponíveis" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex items-center justify-between gap-3"><div><h3 className="font-bold text-slate-900">Materiais disponíveis</h3><p className="mt-0.5 text-sm text-slate-500">Arquivos que seus alunos podem baixar.</p></div>{!loading && <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-600">{materials.length} {materials.length === 1 ? 'arquivo' : 'arquivos'}</span>}</div>
        {loading ? <div className="flex items-center gap-2 py-8 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" />Carregando materiais…</div> : materials.length === 0 ? <div className="mt-5 rounded-xl border border-dashed border-slate-200 px-5 py-10 text-center"><FileText className="mx-auto h-8 w-8 text-slate-300" /><p className="mt-3 text-sm font-semibold text-slate-700">Nenhum material disponibilizado</p><p className="mt-1 text-sm text-slate-500">Adicione um PDF para começar.</p></div> : <ul className="mt-5 divide-y divide-slate-100">{materials.map((material) => <li key={material.id} className="flex items-center gap-3 py-4"><span className="shrink-0 rounded-xl bg-emerald-50 p-2.5 text-emerald-700"><FileText className="h-5 w-5" /></span><div className="min-w-0 flex-1"><p className="break-words text-sm font-bold text-slate-800">{material.title}</p><p className="mt-1 break-all text-xs text-slate-500">{material.fileName} · {formatSize(material.sizeBytes)} · {new Date(material.createdAt).toLocaleDateString('pt-BR')}</p></div><button type="button" aria-label={`Remover ${material.title}`} onClick={() => setPendingRemoval(material)} className="rounded-lg p-2 text-slate-400 hover:bg-red-50 hover:text-red-700"><Trash2 className="h-4 w-4" /></button></li>)}</ul>}
      </section>
      {pendingRemoval && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true" aria-labelledby="remove-material-title"><div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"><div className="flex justify-between gap-4"><h3 id="remove-material-title" className="text-lg font-bold text-slate-900">Remover material?</h3><button type="button" aria-label="Fechar" onClick={() => setPendingRemoval(null)} disabled={Boolean(removing)} className="text-slate-500"><X className="h-5 w-5" /></button></div><p className="mt-2 text-sm text-slate-600">{pendingRemoval.title} deixará de estar disponível para os alunos.</p><div className="mt-6 flex justify-end gap-2"><button type="button" onClick={() => setPendingRemoval(null)} disabled={Boolean(removing)} className="min-h-10 rounded-xl border border-slate-300 px-4 text-sm font-semibold">Cancelar</button><button type="button" onClick={() => void remove(pendingRemoval)} disabled={Boolean(removing)} className="min-h-10 rounded-xl bg-red-700 px-4 text-sm font-bold text-white disabled:opacity-50">{removing ? 'Removendo…' : 'Remover'}</button></div></div></div>}
    </div>
  );
}
