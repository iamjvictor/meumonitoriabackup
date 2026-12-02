'use client';

import React, { useState } from 'react';
import { AlertCircle, Bot, CircleCheck, Eye, Globe, Link2, LoaderCircle, ShieldCheck, TriangleAlert, WalletCards } from 'lucide-react';
import { Badge, Button, Card, FieldInput, FieldSelect } from '@/components/ui';
import { formatBRL, parsePriceToCents, type CourseDetail, type CourseOfferPreview } from '../../services/TeacherCourseService';

export type MonitorOption = { id: string; name: string; status?: string };

export type OfferState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: CourseOfferPreview }
  | { status: 'error'; message: string };

export function CourseOfferPanel({
  course,
  monitors,
  monitorsError,
  offer,
  busy,
  onSelectMonitor,
  onSavePrice,
  onReloadOffer,
}: {
  course: CourseDetail;
  monitors: MonitorOption[] | null;
  monitorsError: string | null;
  offer: OfferState;
  busy: boolean;
  onSelectMonitor: (monitorId: string | null) => void;
  onSavePrice: (priceCents: number) => void;
  onReloadOffer: () => void;
}) {
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <PriceCard course={course} busy={busy} onSavePrice={onSavePrice} />
        <Card variant="glass" padding="md" className="space-y-3">
          <p className="flex items-center gap-1.5 text-[10.5px] font-extrabold uppercase tracking-[0.1em] text-[#2E5B37]">
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" /> Monitor próprio do curso
          </p>
          <label htmlFor="course-monitor" className="block text-sm font-bold text-[#0F2942]">
            Monitor de IA vinculado
          </label>
          <FieldSelect
            id="course-monitor"
            value={course.monitorId ?? ''}
            disabled={busy || monitors === null}
            onChange={(event) => onSelectMonitor(event.target.value || null)}
            aria-describedby="course-monitor-help"
          >
            <option value="">Selecione um monitor</option>
            {(monitors ?? []).map((monitor) => (
              <option key={monitor.id} value={monitor.id}>
                {monitor.name}
              </option>
            ))}
          </FieldSelect>
          <p id="course-monitor-help" className="text-xs leading-relaxed text-[#5A4233]">
            O aluno que comprar a oferta recebe, no mesmo pacote anual, o acesso ao curso e a este monitor.
          </p>
          {monitors === null && !monitorsError && (
            <p role="status" className="text-xs text-[#5A4233]">
              Carregando seus monitores...
            </p>
          )}
          {monitorsError && (
            <p role="alert" className="flex items-start gap-2 text-xs font-semibold text-[#B42318]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {monitorsError}
            </p>
          )}
          {monitors !== null && monitors.length === 0 && (
            <p className="text-xs font-semibold text-[#9A3412]">
              Você ainda não tem monitores. Crie um monitor no painel para vinculá-lo ao curso.
            </p>
          )}
          {course.monitorId && (
            <Badge variant="success" dot>
              <Bot className="h-3.5 w-3.5" aria-hidden="true" /> Vinculado: {course.monitorName ?? 'monitor selecionado'}
            </Badge>
          )}
        </Card>
      </div>

      <div className="space-y-4" aria-live="polite">
        {offer.status === 'loading' && (
          <Card variant="glass" padding="md" role="status" className="flex items-center gap-2 text-sm font-semibold text-[#5A4233]">
            <LoaderCircle className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Calculando a oferta no servidor...
          </Card>
        )}
        {offer.status === 'error' && (
          <Card variant="glass" padding="md" role="alert" className="space-y-2">
            <p className="flex items-start gap-2 text-sm font-semibold text-[#B42318]">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {offer.message}
            </p>
            <p className="text-xs text-[#5A4233]">Os valores só aparecem depois que o servidor os confirma; nada é estimado aqui.</p>
            <Button variant="secondary" size="sm" onClick={onReloadOffer}>
              Tentar novamente
            </Button>
          </Card>
        )}
        {offer.status === 'ready' && (
          <>
            <Card variant="dark" padding="md" className="space-y-3" data-testid="offer-teacher-view">
              <p className="flex items-center gap-1.5 text-[10.5px] font-extrabold uppercase tracking-[0.1em] text-[#76D69B]">
                <WalletCards className="h-3.5 w-3.5" aria-hidden="true" /> Visão exclusiva do professor
              </p>
              <p className="text-xs text-[#F5F1E8]/75">Esta divisão é só sua; o aluno nunca a vê.</p>
              <dl className="space-y-2 text-sm tabular-nums">
                <div className="flex justify-between gap-3">
                  <dt>Valor do curso</dt>
                  <dd className="font-bold">{formatBRL(offer.data.courseCents)}</dd>
                </div>
                <div className="flex justify-between gap-3 rounded-xl border border-[#76D69B]/35 bg-[#76D69B]/12 px-3 py-2 text-[#76D69B]">
                  <dt className="font-bold">Repasse ao professor</dt>
                  <dd className="text-base font-extrabold">{formatBRL(offer.data.teacherCents)}</dd>
                </div>
                <div className="flex justify-between gap-3 text-[#F5F1E8]/80">
                  <dt>Comissão da plataforma</dt>
                  <dd>{formatBRL(offer.data.commissionCents)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt>Parte da plataforma (monitor anual)</dt>
                  <dd className="font-bold">+ {formatBRL(offer.data.monitorPlatformCents)}</dd>
                </div>
                <div className="flex items-end justify-between gap-3 border-t border-[#F5F1E8]/15 pt-3">
                  <dt className="text-xs font-extrabold uppercase tracking-wide text-[#76D69B]">Total ao aluno</dt>
                  <dd className="text-xl font-extrabold">
                    {formatBRL(offer.data.studentTotalCents)}
                    <span className="ml-1 text-xs font-bold text-[#76D69B]">/ano</span>
                  </dd>
                </div>
              </dl>
            </Card>

            <Card variant="surface" padding="md" className="space-y-3 border-2 border-[#2E5B37]/30" data-testid="offer-student-view">
              <p className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] font-extrabold uppercase tracking-[0.1em] text-[#2E5B37]">
                <span className="flex items-center gap-1.5">
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" /> Prévia da oferta para o aluno
                </span>
                <span className="flex items-center gap-1 rounded-full bg-[#E8F3EC] px-2 py-0.5 normal-case">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> Sem divisão interna
                </span>
              </p>
              <h3 className="font-heading text-base font-extrabold text-[#0F2942]">{course.title} + monitor de IA</h3>
              <ul className="space-y-1.5 text-xs text-[#2C1E16]">
                <li className="flex gap-2">
                  <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
                  Acesso anual a todas as videoaulas do curso
                </li>
                <li className="flex gap-2">
                  <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
                  Acesso anual ao monitor{course.monitorName ? ` ${course.monitorName}` : ''}
                </li>
              </ul>
              <div className="rounded-xl border border-[#2E5B37]/20 bg-[#F8F5EE] px-3 py-2.5 tabular-nums">
                <p className="text-xl font-extrabold text-[#132E20]">
                  {formatBRL(offer.data.studentTotalCents)}
                  <span className="ml-1 text-xs font-bold text-[#5A4233]">por ano</span>
                </p>
                <p className="text-xs text-[#5A4233]">Em até {offer.data.maxInstallments}x no cartão</p>
              </div>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}

export function CoursePublishPanel({
  course,
  busy,
  confirming,
  onGoToLesson,
  onRequestPublish,
  onCancelConfirm,
  onConfirmPublish,
}: {
  course: CourseDetail;
  busy: boolean;
  confirming: boolean;
  onGoToLesson: (lessonId: string) => void;
  onRequestPublish: () => void;
  onCancelConfirm: () => void;
  onConfirmPublish: () => void;
}) {
  const { pending, canPublish } = course.readiness;
  const published = course.status === 'PUBLISHED';
  return (
    <Card variant="glass" padding="md" className="max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="flex items-center gap-1.5 text-[10.5px] font-extrabold uppercase tracking-[0.1em] text-[#2E5B37]">
            <Globe className="h-3.5 w-3.5" aria-hidden="true" /> Conferência antes de publicar
          </p>
          <h2 className="font-heading text-lg font-extrabold text-[#0F2942]">Pendências do curso</h2>
        </div>
        {published ? (
          <Badge variant="success" dot>
            Publicado
          </Badge>
        ) : (
          <Badge variant={pending.length > 0 ? 'danger' : 'success'}>
            {pending.length > 0 ? `${pending.length} ${pending.length === 1 ? 'pendência' : 'pendências'}` : 'Sem pendências'}
          </Badge>
        )}
      </div>

      {pending.length === 0 ? (
        <p className="flex items-start gap-2 rounded-xl bg-[#E8F3EC] p-3 text-sm font-semibold text-[#1B4332]">
          <CircleCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> O servidor não encontrou pendências.
        </p>
      ) : (
        <ul className="space-y-2" aria-label="Itens que bloqueiam a publicação">
          {pending.map((item, index) => (
            <li
              key={`${item.code}-${item.lessonId ?? item.moduleId ?? index}`}
              className="flex flex-col gap-2 rounded-xl border border-[#B42318]/25 bg-[#FFF5F4] p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <p className="flex items-start gap-2 text-sm font-semibold text-[#912018]">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {item.message}
              </p>
              {item.lessonId && (
                <Button variant="secondary" size="sm" onClick={() => onGoToLesson(item.lessonId as string)}>
                  Ir para a aula
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {!published && !confirming && (
        <div className="space-y-2">
          <Button variant="primary" size="md" aria-disabled={!canPublish || busy} disabled={!canPublish || busy} onClick={onRequestPublish}>
            <Globe className="h-4 w-4" aria-hidden="true" />
            Publicar curso e oferta
          </Button>
          {!canPublish && (
            <p className="text-xs text-[#5A4233]">Resolva as pendências acima para liberar a publicação.</p>
          )}
        </div>
      )}

      {!published && confirming && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1510]/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="course-confirm-publish-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) onCancelConfirm();
          }}
        >
          <div className="w-full max-w-md rounded-[22px] border border-[#3E2B20]/25 bg-gradient-to-b from-[#F5EFE4] to-[#ECE1CE] p-6 text-[#2C1E16] shadow-2xl">
            <h3 id="course-confirm-publish-title" className="font-heading text-lg font-extrabold text-[#2C1E16]">
              Publicar curso e oferta?
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-[#5A4233]">
              Publicar <strong className="text-[#2C1E16]">“{course.title}”</strong> deixa o curso e a oferta anual disponíveis para os alunos. Deseja confirmar?
            </p>
            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="secondary"
                size="md"
                onClick={onCancelConfirm}
                disabled={busy}
                className="border-[#3E2B20]/25 bg-[#F8F2E7] text-[#3E2B20] hover:bg-[#E5D9C4]"
              >
                Voltar
              </Button>
              <Button variant="primary" size="md" onClick={onConfirmPublish} disabled={busy}>
                {busy ? <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Globe className="h-4 w-4" aria-hidden="true" />}
                Confirmar publicação
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

function PriceCard({
  course,
  busy,
  onSavePrice,
}: {
  course: CourseDetail;
  busy: boolean;
  onSavePrice: (priceCents: number) => void;
}) {
  const saved = course.priceCents ? (course.priceCents / 100).toFixed(2).replace('.', ',') : '';
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const cents = parsePriceToCents(draft);
    if (cents === null) {
      setError('Informe um valor maior que zero, por exemplo 1000,00.');
      return;
    }
    setError(null);
    onSavePrice(cents);
  };
  return (
    <Card variant="glass" padding="md" className="space-y-3">
      <form onSubmit={submit} noValidate className="space-y-2">
        <label htmlFor="course-price" className="block text-sm font-bold text-[#0F2942]">
          Preço do curso (R$)
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <FieldInput
            id="course-price"
            inputMode="decimal"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="1000,00"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'course-price-error' : 'course-price-help'}
          />
          <Button type="submit" variant="secondary" size="md" disabled={busy}>
            Salvar preço
          </Button>
        </div>
        <p id="course-price-help" className="text-xs text-[#5A4233]">
          Defina só o valor do curso; o servidor calcula repasse, comissão e total ao aluno.
        </p>
        {error && (
          <p id="course-price-error" role="alert" className="text-xs font-semibold text-[#B42318]">
            {error}
          </p>
        )}
      </form>
    </Card>
  );
}
