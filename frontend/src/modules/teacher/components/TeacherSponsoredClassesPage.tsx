'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  CreditCard,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  FieldInput,
  FieldSelect,
  FieldTextarea,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTabs,
} from '@/components/ui';
import { TeacherMonitorService, type TeacherMonitor } from '../services/TeacherMonitorService';
import {
  parseSponsoredEmails,
  TeacherSponsoredSeatApiError,
  TeacherSponsoredSeatService,
  type SponsoredBatchQuote,
  type SponsoredSeat,
  type SponsoredSeatBatch,
  type SponsoredSeatBillingType,
  type SponsoredSeatInterval,
  type TeacherSponsoredClass,
  type TeacherSponsoredCourse,
} from '../services/TeacherSponsoredSeatService';

const money = (cents: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);

const formatDate = (value: string) =>
  new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium' }).format(new Date(value));

const seatStatus: Record<string, string> = {
  PENDING_PAYMENT: 'Aguardando pagamento',
  CHECKOUT_PENDING: 'Aguardando pagamento',
  CHECKOUT_PAID_PENDING_PAYMENT: 'Pagamento em processamento',
  PAID_UNCLAIMED: 'Pago; aguardando o aluno',
  ACTIVE: 'Acesso ativo',
  CANCEL_PENDING: 'Acesso até o fim do período',
  EXPIRED: 'Expirado',
  REFUNDED: 'Reembolsado',
  CHARGEBACK: 'Contestação',
};

function userFacingError(cause: unknown, fallback: string) {
  const statusCode =
    cause && typeof cause === 'object' && 'statusCode' in cause && typeof cause.statusCode === 'number'
      ? cause.statusCode
      : 0;
  if (statusCode >= 500) {
    return 'O serviço de turmas está instável. Tente novamente em instantes.';
  }
  if (cause instanceof Error && /erro interno do servidor|internal server error/i.test(cause.message)) {
    return 'O serviço de turmas está instável. Tente novamente em instantes.';
  }
  if (cause instanceof TypeError) {
    return 'Não foi possível conectar ao serviço. Verifique sua conexão e tente novamente.';
  }
  return cause instanceof Error ? cause.message : fallback;
}

function hasCurrentPaidPeriod(seat: SponsoredSeat, now: number) {
  return ['ACTIVE', 'CANCEL_PENDING', 'PAID_UNCLAIMED'].includes(seat.status) &&
    (!seat.startsAt || Date.parse(seat.startsAt) <= now) &&
    (!seat.endsAt || Date.parse(seat.endsAt) > now);
}

function preferRosterSeat(
  candidate: SponsoredSeat,
  candidateCreatedAt: number,
  current: SponsoredSeat,
  currentCreatedAt: number,
  now: number,
) {
  const candidateCurrent = hasCurrentPaidPeriod(candidate, now);
  const currentCurrent = hasCurrentPaidPeriod(current, now);
  if (candidateCurrent !== currentCurrent) return candidateCurrent;
  if (candidateCurrent && candidate.endsAt && current.endsAt && candidate.endsAt !== current.endsAt) {
    return Date.parse(candidate.endsAt) > Date.parse(current.endsAt);
  }
  return candidateCreatedAt > currentCreatedAt;
}

function canEditBatch(batch: SponsoredSeatBatch) {
  return ['PENDING', 'CHECKOUT_PENDING', 'CHECKOUT_CREATION_FAILED'].includes(batch.status);
}

type SponsoredProduct = Pick<TeacherMonitor, 'id' | 'name' | 'status' | 'annualPriceCents'> & {
  kind?: 'COURSE';
  eligible?: boolean;
};

function batchProductKey(batch: SponsoredSeatBatch) {
  return batch.courseId ? `course:${batch.courseId}` : batch.monitorId!;
}

function productInput(key: string) {
  return key.startsWith('course:') ? { courseId: key.slice('course:'.length) } : { monitorId: key };
}

type EditModalTab = 'emails' | 'students';

export function TeacherSponsoredClassesPage() {
  const [renewalTarget, setRenewalTarget] = useState<{
    batch: SponsoredSeatBatch;
    seats: SponsoredSeat[];
    classId?: string;
    interval: SponsoredSeatInterval;
    billingType: SponsoredSeatBillingType;
    quote: SponsoredBatchQuote | null;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [renewalSelection, setRenewalSelection] = useState<Record<string, string[]>>({});
  const [monitors, setMonitors] = useState<SponsoredProduct[]>([]);
  const [courseError, setCourseError] = useState<string | null>(null);
  const [studentSearch, setStudentSearch] = useState('');
  const [batches, setBatches] = useState<SponsoredSeatBatch[]>([]);
  const [monitorId, setMonitorId] = useState('');
  const [interval, setInterval] = useState<SponsoredSeatInterval>('MONTHLY');
  const [billingType, setBillingType] = useState<SponsoredSeatBillingType | null>(null);
  const [paymentMenuOpen, setPaymentMenuOpen] = useState(false);
  const [purchaseStep, setPurchaseStep] = useState(1);
  const [emailsText, setEmailsText] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [expandedMonitors, setExpandedMonitors] = useState<Record<string, boolean>>({});
  const [monitorIntervalFilters, setMonitorIntervalFilters] = useState<
    Record<string, 'ALL' | SponsoredSeatInterval>
  >({});
  const [classesByMonitor, setClassesByMonitor] = useState<Record<string, TeacherSponsoredClass[]>>({});
  const [classErrors, setClassErrors] = useState<Record<string, string>>({});
  const [classFilters, setClassFilters] = useState<Record<string, string>>({});
  const [newClassNames, setNewClassNames] = useState<Record<string, string>>({});
  const [editingClass, setEditingClass] = useState<{
    monitorId: string;
    classId: string;
    name: string;
  } | null>(null);
  const [classActionBusy, setClassActionBusy] = useState<string | null>(null);
  const [memberActionBusy, setMemberActionBusy] = useState<string | null>(null);
  const [selectedPurchaseClassId, setSelectedPurchaseClassId] = useState('');
  const [editingBatchId, setEditingBatchId] = useState<string | null>(null);
  const [editModalTab, setEditModalTab] = useState<EditModalTab>('emails');
  const [editingEmailsText, setEditingEmailsText] = useState('');
  const [updatingBatchId, setUpdatingBatchId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [quote, setQuote] = useState<SponsoredBatchQuote | null>(null);
  const [loading, setLoading] = useState(true);
  const [quoting, setQuoting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorPlacement, setErrorPlacement] = useState<'general' | 'quote' | 'checkout'>('general');
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const parsedEmails = useMemo(() => parseSponsoredEmails(emailsText), [emailsText]);
  const emails = useMemo(() => emailsText.split(/\s+/).filter(Boolean), [emailsText]);
  const publishedMonitors = useMemo(
    () => monitors.filter((monitor) => monitor.status === 'PUBLISHED' && monitor.eligible !== false),
    [monitors],
  );
  const selectedMonitor = publishedMonitors.find((monitor) => monitor.id === monitorId);
  const annualAvailable = selectedMonitor?.kind === 'COURSE' || Boolean(selectedMonitor?.annualPriceCents && selectedMonitor.annualPriceCents > 0);
  const showAnnualCardEstimate = Boolean(quote && interval === 'ANNUAL' && billingType === 'CREDIT_CARD');

  const batchesByMonitor = useMemo(
    () =>
      batches.reduce<Record<string, SponsoredSeatBatch[]>>((groups, batch) => {
        (groups[batchProductKey(batch)] ??= []).push(batch);
        return groups;
      }, {}),
    [batches],
  );

  const monitorsWithBatches = useMemo(
    () => monitors.map((monitor) => ({ monitor, batches: batchesByMonitor[monitor.id] ?? [] })),
    [monitors, batchesByMonitor],
  );

  const kpiStats = useMemo(() => {
    const latestByStudentMonitor = new Map<string, { createdAt: number; seat: SponsoredSeatBatch['seats'][number] }>();
    const uniqueEmails = new Set<string>();
    const now = Date.now();
    for (const batch of batches) {
      const createdAt = new Date(batch.createdAt).getTime();
      for (const seat of batch.seats) {
        const emailKey = seat.email.trim().toLowerCase();
        uniqueEmails.add(emailKey);
        const compositeKey = `${batchProductKey(batch)}:${emailKey}`;
        const existing = latestByStudentMonitor.get(compositeKey);
        if (!existing || preferRosterSeat(seat, createdAt, existing.seat, existing.createdAt, now)) {
          latestByStudentMonitor.set(compositeKey, { createdAt, seat });
        }
      }
    }
    let active = 0;
    let unclaimed = 0;
    let expired = 0;
    for (const { seat } of latestByStudentMonitor.values()) {
      const isExpired = Boolean(seat.endsAt && new Date(seat.endsAt).getTime() <= now);
      if (isExpired || seat.status === 'EXPIRED') expired += 1;
      else if (hasCurrentPaidPeriod(seat, now) && seat.status !== 'PAID_UNCLAIMED') active += 1;
      else if (hasCurrentPaidPeriod(seat, now)) unclaimed += 1;
    }
    const activeClassesCount = Object.values(classesByMonitor)
      .flat()
      .filter((item) => !item.archivedAt).length;
    return {
      totalStudents: uniqueEmails.size,
      active,
      unclaimed,
      expired,
      activeClassesCount,
    };
  }, [batches, classesByMonitor]);

  const editingBatch = useMemo(
    () => (editingBatchId ? batches.find((batch) => batch.id === editingBatchId) ?? null : null),
    [batches, editingBatchId],
  );

  const showError = (message: string | null) => {
    setError(message);
    setErrorPlacement('general');
  };

  const reload = useCallback(async () => {
    setLoading(true);
    setMonitorError(null);
    setHistoryError(null);
    const [monitorResult, batchResult, courseResult] = await Promise.allSettled([
      TeacherMonitorService.listMine(),
      TeacherSponsoredSeatService.listSponsoredBatches(),
      typeof TeacherSponsoredSeatService.listSponsoredCourses === 'function'
        ? TeacherSponsoredSeatService.listSponsoredCourses()
        : Promise.resolve<TeacherSponsoredCourse[]>([]),
    ]);
    const products: SponsoredProduct[] = [
      ...(monitorResult.status === 'fulfilled' ? monitorResult.value : []),
      ...(courseResult.status === 'fulfilled'
        ? courseResult.value.map((course) => ({ ...course, id: `course:${course.id}` }))
        : []),
    ];
    setCourseError(courseResult.status === 'rejected' ? userFacingError(courseResult.reason, 'Não foi possível carregar seus cursos.') : null);
    setMonitorError(monitorResult.status === 'rejected' ? userFacingError(monitorResult.reason, 'Não foi possível carregar seus monitores.') : null);
    setMonitors(products);
    setMonitorId((current) =>
      current && products.some((item) => item.id === current && item.status === 'PUBLISHED' && item.eligible !== false) ? current : '',
    );
    const classResults = await Promise.allSettled(products.map((product) =>
      typeof TeacherSponsoredSeatService.listClasses === 'function'
        ? TeacherSponsoredSeatService.listClasses(product.id)
        : Promise.resolve([]),
    ));
    const nextClasses: Record<string, TeacherSponsoredClass[]> = {};
    const nextClassErrors: Record<string, string> = {};
    classResults.forEach((result, index) => {
      const id = products[index].id;
      if (result.status === 'fulfilled') nextClasses[id] = result.value;
      else nextClassErrors[id] = userFacingError(result.reason, 'Não foi possível carregar as turmas deste produto.');
    });
    setClassesByMonitor(nextClasses);
    setClassErrors(nextClassErrors);
    if (batchResult.status === 'fulfilled') {
      setBatches(batchResult.value);
      setHistoryError(null);
    } else {
      setHistoryError(userFacingError(batchResult.reason, 'Não foi possível carregar o histórico de vagas.'));
      setBatches([]);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (interval === 'ANNUAL' && !annualAvailable) setInterval('MONTHLY');
  }, [annualAvailable, interval]);

  const createClass = async (targetMonitorId: string) => {
    const name = (newClassNames[targetMonitorId] ?? '').trim();
    if (!name) return;
    setClassActionBusy(`${targetMonitorId}:create`);
    try {
      await TeacherSponsoredSeatService.createClass(targetMonitorId, { name });
      setNewClassNames((current) => ({ ...current, [targetMonitorId]: '' }));
      await reload();
    } catch (cause) {
      setClassErrors((current) => ({
        ...current,
        [targetMonitorId]: userFacingError(cause, 'Não foi possível criar a turma.'),
      }));
    } finally {
      setClassActionBusy(null);
    }
  };

  const saveClassName = async () => {
    if (!editingClass) return;
    setClassActionBusy(`${editingClass.monitorId}:${editingClass.classId}`);
    try {
      await TeacherSponsoredSeatService.renameClass(editingClass.monitorId, editingClass.classId, {
        name: editingClass.name.trim(),
      });
      setEditingClass(null);
      await reload();
    } catch (cause) {
      setClassErrors((current) => ({
        ...current,
        [editingClass.monitorId]: userFacingError(cause, 'Não foi possível renomear a turma.'),
      }));
    } finally {
      setClassActionBusy(null);
    }
  };

  const archiveClass = async (targetMonitorId: string, classId: string) => {
    setClassActionBusy(`${targetMonitorId}:${classId}`);
    try {
      await TeacherSponsoredSeatService.archiveClass(targetMonitorId, classId);
      if (selectedPurchaseClassId === classId) setSelectedPurchaseClassId('');
      await reload();
    } catch (cause) {
      setClassErrors((current) => ({
        ...current,
        [targetMonitorId]: userFacingError(cause, 'Não foi possível arquivar a turma.'),
      }));
    } finally {
      setClassActionBusy(null);
    }
  };

  const changeMemberClass = async (
    targetMonitorId: string,
    email: string,
    currentClassId: string | null,
    nextClassId: string,
  ) => {
    const busyKey = `${targetMonitorId}:${email.toLowerCase()}`;
    setMemberActionBusy(busyKey);
    setClassErrors((current) => {
      const next = { ...current };
      delete next[targetMonitorId];
      return next;
    });
    try {
      if (!nextClassId) {
        if (currentClassId) {
          await TeacherSponsoredSeatService.removeClassMember(targetMonitorId, currentClassId, email);
        }
      } else {
        await TeacherSponsoredSeatService.assignClassMember(targetMonitorId, nextClassId, email);
      }
      await reload();
    } catch (cause) {
      setClassErrors((current) => ({
        ...current,
        [targetMonitorId]: userFacingError(cause, 'Não foi possível atualizar a turma do aluno.'),
      }));
    } finally {
      setMemberActionBusy(null);
    }
  };

  const requestQuote = async () => {
    showError(null);
    setNotice(null);
    setQuote(null);
    if (!monitorId) {
      showError('Selecione um produto disponível.');
      return;
    }
    if (!billingType) {
      showError('Selecione a forma de pagamento.');
      return;
    }
    if (!parsedEmails.emails.length) {
      showError('Informe pelo menos um e-mail de aluno.');
      return;
    }
    if (parsedEmails.invalid.length) {
      showError(`Confira os e-mails inválidos: ${parsedEmails.invalid.join(', ')}`);
      return;
    }
    if (parsedEmails.duplicates.length) {
      showError(`Remova os e-mails repetidos: ${parsedEmails.duplicates.join(', ')}`);
      return;
    }
    setQuoting(true);
    try {
      const result = await TeacherSponsoredSeatService.quoteSponsoredBatch({
        ...productInput(monitorId),
        interval,
        beneficiaryEmails: parsedEmails.emails,
        ...(selectedPurchaseClassId ? { classId: selectedPurchaseClassId } : {}),
      });
      setQuote(result);
      setPurchaseStep(3);
    } catch (cause) {
      setError(userFacingError(cause, 'Não foi possível calcular o valor.'));
      setErrorPlacement('quote');
    } finally {
      setQuoting(false);
    }
  };

  const addEmail = () => {
    const value = emailInput.trim().toLowerCase();
    if (!value) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      showError('Informe um e-mail válido.');
      return;
    }
    if (emails.includes(value)) {
      showError('Este e-mail já está na lista.');
      return;
    }
    showError(null);
    setEmailsText([...emails, value].join('\n'));
    setEmailInput('');
    setQuote(null);
  };

  const removeEmail = (email: string) => {
    setEmailsText(emails.filter((item) => item !== email).join('\n'));
    setQuote(null);
  };

  const updatePendingBatch = async (batch: SponsoredSeatBatch) => {
    const parsed = parseSponsoredEmails(editingEmailsText);
    if (!parsed.emails.length || parsed.invalid.length || parsed.duplicates.length) {
      showError('Revise os e-mails: informe endereços válidos e sem repetição.');
      return;
    }
    setUpdatingBatchId(batch.id);
    showError(null);
    try {
      const quoteResult = await TeacherSponsoredSeatService.quoteSponsoredBatch({
        ...productInput(batchProductKey(batch)),
        interval: batch.interval,
        beneficiaryEmails: parsed.emails,
      });
      const result = await TeacherSponsoredSeatService.updateSponsoredBatch(batch.id, {
        beneficiaryEmails: parsed.emails,
        expectedTotalAmountCents: quoteResult.totalAmountCents,
      });
      setEditingBatchId(null);
      window.location.assign(result.checkoutUrl);
    } catch (cause) {
      showError(userFacingError(cause, 'Não foi possível atualizar este lote.'));
    } finally {
      setUpdatingBatchId(null);
    }
  };

  const cancelBatch = async (batchId: string) => {
    setCancellingId(batchId);
    showError(null);
    setNotice(null);
    try {
      await TeacherSponsoredSeatService.cancelSponsoredBatch(batchId);
      setNotice('A renovação foi cancelada. Os alunos mantêm acesso até o fim do período pago.');
      await reload();
    } catch (cause) {
      showError(userFacingError(cause, 'Não foi possível cancelar a renovação.'));
    } finally {
      setCancellingId(null);
    }
  };

  const startCheckout = async () => {
    if (!quote || !billingType) return;
    setCreating(true);
    showError(null);
    try {
      const result = await TeacherSponsoredSeatService.createSponsoredBatch({
        ...productInput(monitorId),
        interval,
        billingType,
        beneficiaryEmails: parsedEmails.emails,
        expectedTotalAmountCents: quote.totalAmountCents,
        ...(selectedPurchaseClassId ? { classId: selectedPurchaseClassId } : {}),
      });
      window.location.assign(result.checkoutUrl);
    } catch (cause) {
      if (cause instanceof TeacherSponsoredSeatApiError && cause.code === 'PRICE_CHANGED') {
        setQuote(null);
        setPurchaseStep(2);
        setError('O preço foi atualizado. Revise a cotação antes de continuar.');
        setErrorPlacement('quote');
      } else {
        setError(userFacingError(cause, 'Não foi possível abrir o checkout.'));
        setErrorPlacement('checkout');
      }
    } finally {
      setCreating(false);
    }
  };

  const openRenewal = (batch: SponsoredSeatBatch, seats: SponsoredSeat[], classId?: string) => {
    setRenewalTarget({ batch, seats, classId, interval: batch.interval, billingType: batch.billingType, quote: null, busy: false, error: null });
  };

  const quoteRenewal = async () => {
    if (!renewalTarget) return;
    setRenewalTarget((current) =>
      current ? { ...current, busy: true, error: null, quote: null } : current,
    );
    try {
      const quoteResult = await TeacherSponsoredSeatService.quoteSponsoredBatch({
        ...productInput(batchProductKey(renewalTarget.batch)),
        interval: renewalTarget.interval,
        beneficiaryEmails: renewalTarget.seats.map((seat) => seat.email),
        ...(renewalTarget.classId ? { classId: renewalTarget.classId } : {}),
      });
      setRenewalTarget((current) => (current ? { ...current, quote: quoteResult, busy: false } : current));
    } catch (cause) {
      setRenewalTarget((current) =>
        current
          ? { ...current, busy: false, error: userFacingError(cause, 'Não foi possível calcular a renovação.') }
          : current,
      );
    }
  };

  const checkoutRenewal = async () => {
    if (!renewalTarget?.quote) return;
    setRenewalTarget((current) => (current ? { ...current, busy: true, error: null } : current));
    try {
      const result = await TeacherSponsoredSeatService.createSponsoredBatch({
        ...productInput(batchProductKey(renewalTarget.batch)),
        interval: renewalTarget.interval,
        billingType: renewalTarget.billingType,
        beneficiaryEmails: renewalTarget.seats.map((seat) => seat.email),
        ...(renewalTarget.classId ? { classId: renewalTarget.classId } : {}),
        expectedTotalAmountCents: renewalTarget.quote.totalAmountCents,
      });
      window.location.assign(result.checkoutUrl);
    } catch (cause) {
      const priceChanged = cause instanceof TeacherSponsoredSeatApiError && cause.code === 'PRICE_CHANGED';
      setRenewalTarget((current) =>
        current
          ? {
              ...current,
              busy: false,
              quote: priceChanged ? null : current.quote,
              error: priceChanged
                ? 'O preço mudou. Calcule novamente para confirmar o novo valor.'
                : userFacingError(cause, 'Não foi possível abrir o pagamento.'),
            }
          : current,
      );
    }
  };

  const selectedClassName =
    classesByMonitor[monitorId]?.find((item) => item.id === selectedPurchaseClassId)?.name ?? 'Sem turma';

  const planSummaryLabel =
    interval === 'MONTHLY'
      ? billingType === 'PIX'
        ? 'Mensal · pagamento único para 1 mês'
        : billingType === 'CREDIT_CARD'
          ? 'Mensal recorrente'
          : 'Mensal · acesso por 1 mês'
      : 'Anual · 12 meses';

  return (
    <div className="bg-forest-beige-mesh min-h-screen overflow-x-clip text-[#2C1E16]">
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:space-y-8 sm:px-6 sm:py-8 lg:px-8">
        <header className="glass-surface-warm flex flex-col gap-4 rounded-[20px] p-5 sm:flex-row sm:items-end sm:justify-between sm:p-6">
          <div className="min-w-0">
            <Link
              href="/professor"
              className="mb-2 inline-flex min-h-10 items-center gap-2 rounded-xl px-2 text-sm font-semibold text-[#5A4233] transition-colors hover:bg-[#E5D9C4]/70 hover:text-[#2C1E16]"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              Voltar ao painel
            </Link>
            <p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-[#2E5B37]">
              Gestão de alunos
            </p>
            <h1 className="mt-1 font-heading text-2xl font-extrabold tracking-tight text-[#2C1E16] sm:text-[28px]">
              Turmas patrocinadas
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-[#5A4233]">
              Escolha um monitor ou curso disponível, informe os alunos e compre as vagas para eles.
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void reload()}
            className="w-full sm:w-auto"
          >
            {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {loading ? 'Atualizando…' : 'Atualizar'}
          </Button>
        </header>

        {/* Alerts & Status */}
        {error && errorPlacement === 'general' && (
          <div
            role="alert"
            className="flex items-start gap-3 rounded-2xl border border-[#FEE4E2]/40 bg-[#FEE4E2] p-4 text-sm text-[#B42318]"
          >
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
            <span className="min-w-0 break-words font-medium">{error}</span>
          </div>
        )}

        {monitorError && historyError ? (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-2xl border border-[#FEE4E2]/40 bg-[#FEE4E2] p-4 text-sm text-[#7A271A] sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#B42318]" />
              <div>
                <p className="font-bold text-[#7A271A]">Não foi possível carregar os dados das turmas.</p>
                <p className="mt-0.5 text-[#912018]">
                  Monitores e histórico de vagas estão temporariamente indisponíveis.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={loading}
              onClick={() => void reload()}
              className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[#B42318]/25 bg-white px-3.5 text-xs font-bold text-[#B42318] transition-colors hover:bg-[#FEF3F2] disabled:opacity-60"
            >
              {loading && <LoaderCircle className="h-4 w-4 animate-spin" />}
              Tentar novamente
            </button>
          </div>
        ) : monitorError && !publishedMonitors.length ? (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-2xl border border-[#FEE4E2]/40 bg-[#FEE4E2] p-4 text-sm text-[#7A271A] sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#B42318]" />
              <div>
                <p className="font-bold text-[#7A271A]">Não foi possível carregar seus monitores.</p>
                <p className="mt-0.5 text-[#912018]">{monitorError}</p>
              </div>
            </div>
            <button
              type="button"
              disabled={loading}
              onClick={() => void reload()}
              className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[#B42318]/25 bg-white px-3.5 text-xs font-bold text-[#B42318] transition-colors hover:bg-[#FEF3F2] disabled:opacity-60"
            >
              {loading && <LoaderCircle className="h-4 w-4 animate-spin" />}
              Tentar novamente
            </button>
          </div>
        ) : null}

        {notice && (
          <div
            role="status"
            className="rounded-2xl border border-[#76D69B]/35 bg-[#E8F3EC] p-4 text-sm font-medium text-[#132E20]"
          >
            {notice}
          </div>
        )}

        {!monitorError && historyError && (
          <div
            role="status"
            className="flex flex-col gap-3 rounded-2xl border border-[#FEF3C7]/60 bg-[#FEF3C7] p-4 text-sm text-[#7A2E0E] sm:flex-row sm:items-center sm:justify-between"
          >
            <span>
              <strong>Histórico de vagas indisponível.</strong> Você ainda pode iniciar uma nova compra.{' '}
              {historyError}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void reload()}
              className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[#B54708]/25 bg-white px-3.5 text-xs font-bold text-[#B54708] transition-colors hover:bg-[#FFFBEB] disabled:opacity-60"
            >
              {loading && <LoaderCircle className="h-4 w-4 animate-spin" />}
              Tentar novamente
            </button>
          </div>
        )}

        {/* KPI Overview Strip */}
        <section aria-label="Indicadores de vagas patrocinadas" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <Card variant="kpi" padding="md">
            <span className="min-h-[28px] text-[11px] font-bold uppercase tracking-[0.08em] text-[#0F2942]/55">
              Total patrocinados
            </span>
            <span className="font-heading text-2xl font-extrabold tabular-nums text-[#0F2942] sm:text-[28px]">
              {kpiStats.totalStudents}
            </span>
            <span className="text-xs text-[#0F2942]/60">
              {kpiStats.activeClassesCount} {kpiStats.activeClassesCount === 1 ? 'turma ativa' : 'turmas ativas'}
            </span>
          </Card>

          <Card variant="kpi" padding="md">
            <span className="min-h-[28px] text-[11px] font-bold uppercase tracking-[0.08em] text-[#0F2942]/55">
              Acessos ativos
            </span>
            <span className="font-heading text-2xl font-extrabold tabular-nums text-[#2E5B37] sm:text-[28px]">
              {kpiStats.active}
            </span>
            <span className="text-xs text-[#0F2942]/60">vagas em uso</span>
          </Card>

          <Card variant="kpi" padding="md">
            <span className="min-h-[28px] text-[11px] font-bold uppercase tracking-[0.08em] text-[#0F2942]/55">
              Convites pendentes
            </span>
            <span className="font-heading text-2xl font-extrabold tabular-nums text-[#B54708] sm:text-[28px]">
              {kpiStats.unclaimed}
            </span>
            <span className="text-xs text-[#0F2942]/60">pagos sem cadastro</span>
          </Card>

          <Card variant="kpi" padding="md">
            <span className="min-h-[28px] text-[11px] font-bold uppercase tracking-[0.08em] text-[#0F2942]/55">
              Vagas vencidas
            </span>
            <span className="font-heading text-2xl font-extrabold tabular-nums text-[#B42318] sm:text-[28px]">
              {kpiStats.expired}
            </span>
            <span className="text-xs text-[#0F2942]/60">prontas para renovar</span>
          </Card>
        </section>

        {/* Purchase Studio */}
        <section className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start lg:gap-6">
          <Card variant="glass" padding="lg">
            <div className="mb-5 flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#E8F3EC] text-[#2E5B37]">
                <Plus className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <h2 className="font-heading text-lg font-bold text-[#0F2942]">Adicionar alunos</h2>
                <p className="mt-1 text-sm text-[#0F2942]/70">
                  Você pode comprar vagas em momentos diferentes, conforme precisar.
                </p>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-[#0F2942]/65">
                <LoaderCircle className="h-4 w-4 animate-spin text-[#2E5B37]" />
                Carregando seus monitores…
              </div>
            ) : monitorError && !publishedMonitors.length ? (
              <div className="rounded-2xl border border-[#B54708]/20 bg-[#FEF3C7] p-4 text-sm text-[#7A2E0E]">
                Não foi possível carregar a lista de monitores. Tente novamente.
              </div>
            ) : publishedMonitors.length === 0 ? (
              <div className="rounded-2xl border border-[#B54708]/20 bg-[#FEF3C7] p-4 text-sm text-[#7A2E0E]">
                Publique um monitor ou disponibilize um curso para adicionar alunos.
              </div>
            ) : (
              <div className="space-y-5">
                <nav
                  aria-label="Etapas da compra"
                  className="grid grid-cols-3 gap-1.5 rounded-[14px] border border-[#0F2942]/10 bg-[#F8F5EE] p-1.5"
                >
                  {['Plano', 'Alunos', 'Revisão'].map((label, index) => {
                    const stepNum = index + 1;
                    const isCurrent = purchaseStep === stepNum;
                    const isDone = purchaseStep > stepNum;
                    return (
                      <div
                        key={label}
                        aria-current={isCurrent ? 'step' : undefined}
                        className={`flex items-center gap-2 rounded-[10px] px-2.5 py-2 text-xs font-bold transition-colors sm:px-3 sm:text-sm ${
                          isCurrent
                            ? 'border border-[#0F2942]/12 bg-white text-[#132E20] shadow-xs'
                            : isDone
                              ? 'text-[#2E5B37]'
                              : 'text-[#0F2942]/45'
                        }`}
                      >
                        <span
                          className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] font-extrabold ${
                            isCurrent
                              ? 'bg-[#132E20] text-white'
                              : isDone
                                ? 'bg-[#E8F3EC] text-[#2E5B37]'
                                : 'bg-[#0F2942]/10 text-[#0F2942]/50'
                          }`}
                        >
                          {stepNum}
                        </span>
                        <span className="truncate">{label}</span>
                      </div>
                    );
                  })}
                </nav>

                {purchaseStep === 1 && (
                  <div className="space-y-5" aria-label="Etapa 1: escolha do plano">
                    <label className="block text-sm font-bold text-[#0F2942]">
                      {monitors.some((item) => item.kind === 'COURSE') ? '1. Escolha o produto' : '1. Escolha o monitor'}
                      <FieldSelect
                        value={monitorId}
                        onChange={(event) => {
                          setMonitorId(event.target.value);
                          setBillingType(null);
                          setPaymentMenuOpen(false);
                          setQuote(null);
                          setSelectedPurchaseClassId('');
                          showError(null);
                        }}
                        className="mt-1.5"
                      >
                        <option value="">Selecione um produto</option>
                        {publishedMonitors.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.kind === 'COURSE' ? `Curso · ${item.name}` : item.name}
                          </option>
                        ))}
                      </FieldSelect>
                    </label>

                    {selectedMonitor && (
                      <>
                        <fieldset>
                          <legend className="mb-2 text-sm font-bold text-[#0F2942]">
                            2. Período de acesso
                          </legend>
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (interval !== 'MONTHLY') setBillingType(null);
                                setInterval('MONTHLY');
                                setPaymentMenuOpen(false);
                                setQuote(null);
                                showError(null);
                              }}
                              aria-pressed={interval === 'MONTHLY'}
                              className={`min-h-[84px] rounded-2xl border-[1.5px] p-3.5 text-left transition-colors ${
                                interval === 'MONTHLY'
                                  ? 'border-[#2E5B37] bg-[#E8F3EC]'
                                  : 'border-[#0F2942]/18 bg-white hover:border-[#2E5B37]/60'
                              }`}
                            >
                              <span className="block text-sm font-extrabold text-[#0F2942]">Mensal</span>
                              <span className="mt-1 block text-xs leading-relaxed text-[#0F2942]/70">
                                Acesso por um mês; a renovação pode ser manual ou automática.
                              </span>
                            </button>

                            <button
                              type="button"
                              disabled={!annualAvailable}
                              onClick={() => {
                                if (interval !== 'ANNUAL') setBillingType(null);
                                setInterval('ANNUAL');
                                setPaymentMenuOpen(false);
                                setQuote(null);
                                showError(null);
                              }}
                              aria-pressed={interval === 'ANNUAL'}
                              className={`min-h-[84px] rounded-2xl border-[1.5px] p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                interval === 'ANNUAL'
                                  ? 'border-[#2E5B37] bg-[#E8F3EC]'
                                  : 'border-[#0F2942]/18 bg-white hover:border-[#2E5B37]/60'
                              }`}
                            >
                              <span className="block text-sm font-extrabold text-[#0F2942]">
                                Anual · 12 meses
                              </span>
                              <span className="mt-1 block text-xs leading-relaxed text-[#0F2942]/70">
                                {annualAvailable
                                  ? 'Compra única; a renovação será manual.'
                                  : 'Ainda não configurado para este monitor.'}
                              </span>
                            </button>
                          </div>
                        </fieldset>

                        <div className="space-y-2.5">
                          <p className="text-sm font-bold text-[#0F2942]">3. Forma de pagamento</p>
                          <button
                            type="button"
                            aria-expanded={paymentMenuOpen}
                            aria-controls="sponsored-payment-method-options"
                            onClick={() => setPaymentMenuOpen((open) => !open)}
                            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-[#0F2942]/22 bg-white px-3.5 text-left text-sm font-semibold text-[#0F2942] transition-colors hover:border-[#2E5B37]"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <CreditCard className="h-4 w-4 shrink-0 text-[#2E5B37]" />
                              <span className="truncate">
                                {billingType
                                  ? `Forma de pagamento: ${billingType === 'PIX' ? 'Pix' : 'Cartão de crédito'}`
                                  : 'Forma de pagamento'}
                              </span>
                            </span>
                            <ChevronDown
                              className={`h-4 w-4 shrink-0 text-[#0F2942]/60 transition-transform ${
                                paymentMenuOpen ? 'rotate-180' : ''
                              }`}
                            />
                          </button>

                          {paymentMenuOpen && (
                            <div
                              id="sponsored-payment-method-options"
                              className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                            >
                              <button
                                type="button"
                                aria-pressed={billingType === 'PIX'}
                                onClick={() => {
                                  setBillingType('PIX');
                                  setPaymentMenuOpen(false);
                                  setQuote(null);
                                  showError(null);
                                }}
                                className={`min-h-[84px] rounded-2xl border-[1.5px] p-3.5 text-left transition-colors ${
                                  billingType === 'PIX'
                                    ? 'border-[#2E5B37] bg-[#E8F3EC]'
                                    : 'border-[#0F2942]/18 bg-white hover:border-[#2E5B37]/60'
                                }`}
                              >
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-bold text-[#0F2942]">Pix</span>
                                  <Badge variant="success">Recomendado</Badge>
                                </span>
                                <span className="mt-1 block text-xs leading-relaxed text-[#0F2942]/70">
                                  {interval === 'MONTHLY'
                                    ? 'Pagamento único para um mês; a renovação será manual.'
                                    : 'Pagamento único para 12 meses.'}
                                </span>
                              </button>

                              <button
                                type="button"
                                aria-pressed={billingType === 'CREDIT_CARD'}
                                onClick={() => {
                                  setBillingType('CREDIT_CARD');
                                  setPaymentMenuOpen(false);
                                  setQuote(null);
                                  showError(null);
                                }}
                                className={`min-h-[84px] rounded-2xl border-[1.5px] p-3.5 text-left transition-colors ${
                                  billingType === 'CREDIT_CARD'
                                    ? 'border-[#2E5B37] bg-[#E8F3EC]'
                                    : 'border-[#0F2942]/18 bg-white hover:border-[#2E5B37]/60'
                                }`}
                              >
                                <span className="block text-sm font-bold text-[#0F2942]">
                                  Cartão de crédito
                                </span>
                                <span className="mt-1 block text-xs leading-relaxed text-[#0F2942]/70">
                                  {interval === 'MONTHLY'
                                    ? 'Cobrança recorrente no cartão.'
                                    : 'À vista ou em até 12x; escolha no checkout.'}
                                </span>
                              </button>
                            </div>
                          )}

                          {!billingType && (
                            <p className="text-xs text-[#0F2942]/60">
                              Selecione a forma de pagamento para revisar a compra.
                            </p>
                          )}
                        </div>
                      </>
                    )}

                    <div className="flex justify-end pt-1">
                      <Button
                        variant="primary"
                        size="md"
                        disabled={!monitorId || !billingType}
                        onClick={() => {
                          showError(null);
                          setPurchaseStep(2);
                        }}
                        className="w-full sm:w-auto"
                      >
                        Continuar para alunos
                      </Button>
                    </div>
                  </div>
                )}

                {purchaseStep === 2 && (
                  <div className="space-y-4" aria-label="Etapa 2: adicione os alunos">
                    <label className="block text-sm font-bold text-[#0F2942]">
                      Turma para esta compra (opcional)
                      <FieldSelect
                        value={selectedPurchaseClassId}
                        onChange={(event) => setSelectedPurchaseClassId(event.target.value)}
                        className="mt-1.5"
                      >
                        <option value="">Sem turma</option>
                        {(classesByMonitor[monitorId] ?? [])
                          .filter((item) => !item.archivedAt)
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name}
                            </option>
                          ))}
                      </FieldSelect>
                      <span className="mt-1 block text-xs font-normal text-[#0F2942]/60">
                        A turma só organiza a lista; não altera o acesso do aluno.
                      </span>
                    </label>

                    <div>
                      <label
                        htmlFor="sponsored-student-email"
                        className="block text-sm font-bold text-[#0F2942]"
                      >
                        4. Adicione os alunos um por vez
                      </label>
                      <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
                        <FieldInput
                          id="sponsored-student-email"
                          type="email"
                          value={emailInput}
                          onChange={(event) => setEmailInput(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              addEmail();
                            }
                          }}
                          placeholder="aluno@email.com"
                          className="min-w-0 flex-1"
                        />
                        <Button
                          variant="secondary"
                          size="md"
                          onClick={addEmail}
                          className="w-full shrink-0 border-[#2E5B37] text-[#132E20] hover:bg-[#E8F3EC] sm:w-auto"
                        >
                          <Plus className="h-4 w-4" />
                          Adicionar
                        </Button>
                      </div>

                      {emails.length > 0 && (
                        <ul className="mt-3 space-y-2">
                          {emails.map((email) => (
                            <li
                              key={email}
                              className="flex items-center justify-between gap-2 rounded-xl border border-[#0F2942]/12 bg-[#F8F5EE] px-3.5 py-2.5 text-sm text-[#0F2942]"
                            >
                              <span className="min-w-0 break-all font-medium">{email}</span>
                              <button
                                type="button"
                                aria-label={`Remover ${email}`}
                                onClick={() => removeEmail(email)}
                                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#B42318] transition-colors hover:bg-[#FEE4E2]"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}

                      <span className="mt-1.5 block text-xs text-[#0F2942]/60">
                        {emails.length} {emails.length === 1 ? 'aluno' : 'alunos'} na compra.
                      </span>
                    </div>

                    {!!parsedEmails.duplicates.length && (
                      <p className="text-sm font-medium text-[#B42318]">
                        E-mails repetidos: {parsedEmails.duplicates.join(', ')}
                      </p>
                    )}
                    {!!parsedEmails.invalid.length && (
                      <p className="text-sm font-medium text-[#B42318]">
                        E-mails inválidos: {parsedEmails.invalid.join(', ')}
                      </p>
                    )}

                    <div className="flex flex-col-reverse gap-2.5 pt-1 sm:flex-row sm:items-center sm:justify-between">
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => {
                          showError(null);
                          setPurchaseStep(1);
                        }}
                        className="w-full sm:w-auto"
                      >
                        Voltar ao plano
                      </Button>
                      <Button
                        variant="primary"
                        size="md"
                        disabled={
                          quoting ||
                          !billingType ||
                          !monitorId ||
                          !parsedEmails.emails.length ||
                          !!parsedEmails.invalid.length ||
                          !!parsedEmails.duplicates.length
                        }
                        onClick={() => void requestQuote()}
                        className="w-full sm:w-auto"
                      >
                        {quoting && <LoaderCircle className="h-4 w-4 animate-spin" />}
                        Calcular valores e revisar
                      </Button>
                    </div>

                    {error && errorPlacement === 'quote' && (
                      <div
                        role="alert"
                        className="rounded-xl border border-[#B42318]/25 bg-[#FEE4E2] p-3.5 text-sm font-medium text-[#B42318]"
                      >
                        {error}
                      </div>
                    )}
                  </div>
                )}

                {purchaseStep === 3 && quote && (
                  <div className="space-y-4" aria-label="Etapa 3: revisão da compra">
                    <Card
                      variant="subtle"
                      padding="md"
                      className="border-[#2E5B37]/25 bg-[#E8F3EC] text-[#132E20]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="font-heading text-base font-bold text-[#132E20]">
                          Revise a compra
                        </h3>
                        <Badge variant="success" dot>
                          Cotação confirmada
                        </Badge>
                      </div>
                      <div className="mt-3 space-y-2 text-sm text-[#132E20]">
                        <p>
                          {quote.seatCount} {quote.seatCount === 1 ? 'vaga' : 'vagas'} ·{' '}
                          {interval === 'MONTHLY'
                            ? billingType === 'PIX'
                              ? 'mensal, pagamento único para 1 mês'
                              : 'mensal, recorrente'
                            : 'anual, 12 meses'}
                        </p>
                        <p>
                          Forma de pagamento: {billingType === 'PIX' ? 'Pix' : 'Cartão de crédito'}
                        </p>
                        <p className="break-words">Alunos: {parsedEmails.emails.join(', ')}</p>
                        <p className="tabular-nums">
                          Valor por vaga: {money(quote.platformAmountCents)}
                        </p>
                        <p className="border-t border-[#2E5B37]/20 pt-2.5 font-heading text-base font-extrabold tabular-nums">
                          Total: {money(quote.totalAmountCents)}
                          {interval === 'MONTHLY'
                            ? billingType === 'PIX'
                              ? ' (pagamento único para 1 mês)'
                              : '/mês'
                            : billingType === 'CREDIT_CARD'
                              ? ' (à vista ou em até 12x no cartão)'
                              : ' (pagamento único)'}
                        </p>
                        {showAnnualCardEstimate && (
                          <p className="font-bold tabular-nums">
                            Estimativa: até 12x de {money(quote.totalAmountCents / 12)}
                          </p>
                        )}
                        <p className="text-xs text-[#2E5B37]">
                          Não há repasse ao professor nesta compra.
                        </p>
                        <p className="text-xs text-[#2E5B37]">
                          Turma: {selectedClassName} · a classificação não altera o acesso.
                        </p>
                      </div>
                    </Card>

                    <div className="flex flex-col-reverse gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => setPurchaseStep(2)}
                        className="w-full sm:w-auto"
                      >
                        Voltar aos alunos
                      </Button>
                      <Button
                        variant="accent"
                        size="lg"
                        disabled={creating}
                        onClick={() => void startCheckout()}
                        className="w-full sm:w-auto"
                      >
                        {creating && <LoaderCircle className="h-4 w-4 animate-spin" />}
                        Ir para pagamento
                      </Button>
                    </div>

                    {error && errorPlacement === 'checkout' && (
                      <div
                        role="alert"
                        className="rounded-xl border border-[#B42318]/25 bg-[#FEE4E2] p-3.5 text-sm font-medium text-[#B42318]"
                      >
                        {error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>

          {/* Dark Summary Card */}
          <Card
            as="aside"
            variant="dark"
            padding="lg"
            aria-label="Resumo da compra"
            className="lg:sticky lg:top-6"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[#76D69B]/20 pb-4">
              <h2 className="font-heading text-base font-bold text-white">Resumo da compra</h2>
              <Badge variant="highlight">Etapa {purchaseStep}/3</Badge>
            </div>

            <dl className="mt-4 divide-y divide-[#76D69B]/15 text-xs sm:text-sm">
              <div className="flex items-start justify-between gap-3 py-2.5">
                <dt className="text-[#F2F7F4]/65">Produto</dt>
                <dd className="min-w-0 break-words text-right font-semibold text-white">
                  {selectedMonitor?.name ?? 'Selecione um produto'}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3 py-2.5">
                <dt className="text-[#F2F7F4]/65">Plano</dt>
                <dd className="min-w-0 text-right font-semibold text-white">{planSummaryLabel}</dd>
              </div>
              <div className="flex items-start justify-between gap-3 py-2.5">
                <dt className="text-[#F2F7F4]/65">Turma</dt>
                <dd className="min-w-0 break-words text-right font-semibold text-white">
                  {selectedClassName}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3 py-2.5">
                <dt className="text-[#F2F7F4]/65">Pagamento</dt>
                <dd className="text-right font-semibold text-white">
                  {billingType
                    ? billingType === 'PIX'
                      ? 'Pix'
                      : 'Cartão de crédito'
                    : 'Selecione uma forma'}
                </dd>
              </div>
              <div className="py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-[#F2F7F4]/65">Alunos</dt>
                  <dd className="font-semibold tabular-nums text-white">{emails.length}</dd>
                </div>
                {emails.length > 0 && (
                  <ul className="mt-2 max-h-36 space-y-1 overflow-auto rounded-xl bg-white/[0.04] p-2.5 text-xs text-[#E8F3EC]/85">
                    {emails.map((email) => (
                      <li key={email} className="break-all">
                        {email}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </dl>

            {quote && (
              <div className="mt-4 space-y-2 border-t border-[#76D69B]/25 pt-4">
                <div className="flex items-center justify-between text-xs text-[#F2F7F4]/75">
                  <span>Valor por vaga</span>
                  <span className="font-bold tabular-nums text-white">
                    {money(quote.platformAmountCents)}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2 pt-1">
                  <span className="text-xs font-bold uppercase tracking-wider text-[#76D69B]">
                    Total
                  </span>
                  <span className="font-heading text-xl font-extrabold tabular-nums text-white">
                    {money(quote.totalAmountCents)}
                    {interval === 'MONTHLY'
                      ? billingType === 'PIX'
                        ? ' · pagamento único para 1 mês'
                        : '/mês'
                      : ''}
                  </span>
                </div>
                {showAnnualCardEstimate && (
                  <div className="rounded-xl border border-[#76D69B]/20 bg-[#76D69B]/10 p-3 text-xs">
                    <p className="font-bold tabular-nums text-[#76D69B]">
                      Estimativa: até 12x de {money(quote.totalAmountCents / 12)}
                    </p>
                    <p className="mt-1 text-[11px] leading-relaxed text-[#E8F3EC]/80">
                      Estimativa informativa; condições e valor final serão confirmados no checkout Asaas.
                    </p>
                  </div>
                )}
              </div>
            )}

            <p className="mt-4 border-t border-white/10 pt-3 text-[11px] leading-relaxed text-[#E8F3EC]/70">
              O valor é calculado pela plataforma. Nenhum repasse será feito ao professor.
            </p>
          </Card>
        </section>

        {/* Roster Section */}
        <section className="space-y-4">
          <div className="glass-surface-warm flex flex-col gap-2 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-heading text-xl font-bold text-[#2C1E16]">Turmas e alunos</h2>
              <p className="mt-0.5 text-sm text-[#5A4233]">
                Acompanhe o cadastro e o período de acesso de cada aluno.
              </p>
            </div>
            <Badge variant="success" className="self-start tabular-nums sm:self-auto">
              <Users className="h-3.5 w-3.5" />
              {kpiStats.totalStudents} {kpiStats.totalStudents === 1 ? 'aluno' : 'alunos'}
            </Badge>
          </div>

          {courseError && <p role="alert" className="text-sm text-[#5A4233]">{courseError}</p>}
          {!loading && monitorsWithBatches.length > 0 && (
            <label className="block text-sm font-semibold text-[#0F2942]">
              Filtrar aluno por nome ou e-mail
              <FieldInput value={studentSearch} onChange={(event) => setStudentSearch(event.target.value)} className="mt-1 max-w-md" />
            </label>
          )}
          {loading ? (
            <Card variant="surface" padding="md">
              <p className="flex items-center gap-2 text-sm text-[#0F2942]/65">
                <LoaderCircle className="h-4 w-4 animate-spin text-[#2E5B37]" />
                Carregando suas turmas…
              </p>
            </Card>
          ) : monitorsWithBatches.length === 0 ? (
            <Card variant="surface" padding="lg" className="text-center text-sm text-[#0F2942]/70">
              Você ainda não tem monitores ou cursos cadastrados.
            </Card>
          ) : (
            <div className="space-y-4">
              {monitorsWithBatches.map(({ monitor, batches: monitorBatches }) => {
                const selectedFilter = monitorIntervalFilters[monitor.id] ?? 'ALL';
                const selectedClassFilter = classFilters[monitor.id] ?? 'ALL';
                const monitorClasses = classesByMonitor[monitor.id] ?? [];
                const activeClasses = monitorClasses.filter((item) => !item.archivedAt);
                const visibleBatches = monitorBatches.filter(
                  (batch) => selectedFilter === 'ALL' || batch.interval === selectedFilter,
                );
                const latestSeatByEmail = new Map<
                  string,
                  { batch: SponsoredSeatBatch; seat: SponsoredSeatBatch['seats'][number] }
                >();
                const now = Date.now();
                const recurringEmails = new Set(
                  monitorBatches.filter((batch) => batch.hasRecurringBilling).flatMap((batch) =>
                    batch.seats.filter((seat) => seat.status !== 'REVOKED').map((seat) => seat.email.trim().toLowerCase()),
                  ),
                );
                const editableBatchByEmail = new Map<string, SponsoredSeatBatch>();
                for (const batch of visibleBatches) {
                  for (const seat of batch.seats) {
                    const key = seat.email.trim().toLowerCase();
                    const current = latestSeatByEmail.get(key);
                    const editableBatch = editableBatchByEmail.get(key);
                    if (canEditBatch(batch) && (!editableBatch || Date.parse(batch.createdAt) > Date.parse(editableBatch.createdAt))) {
                      editableBatchByEmail.set(key, batch);
                    }
                    if (!current || preferRosterSeat(
                      seat, Date.parse(batch.createdAt), current.seat, Date.parse(current.batch.createdAt), now,
                    )) {
                      latestSeatByEmail.set(key, { batch, seat });
                    }
                  }
                }
                const studentQuery = studentSearch.trim().toLowerCase();
                const visibleStudents = [...latestSeatByEmail.values()].filter(({ seat }) => {
                  if (studentQuery && !`${seat.email} ${seat.studentName ?? ''}`.toLowerCase().includes(studentQuery)) return false;
                  if (selectedClassFilter === 'UNASSIGNED') return !seat.classId;
                  return selectedClassFilter === 'ALL' || seat.classId === selectedClassFilter;
                });
                const studentCount = latestSeatByEmail.size;
                const studentGroups = new Map<
                  string,
                  { label: string; students: typeof visibleStudents }
                >();
                for (const student of visibleStudents) {
                  const classId = student.seat.classId ?? 'UNASSIGNED';
                  const label =
                    classId === 'UNASSIGNED'
                      ? 'Sem turma'
                      : monitorClasses.find((item) => item.id === classId)?.name ??
                        student.seat.className ??
                        'Turma';
                  if (!studentGroups.has(classId)) studentGroups.set(classId, { label, students: [] });
                  studentGroups.get(classId)!.students.push(student);
                }
                if (studentQuery && !visibleStudents.length) return null;
                const isOpen = Boolean(studentQuery) || (expandedMonitors[monitor.id] ?? false);

                return (
                  <details
                    key={monitor.id}
                    open={isOpen}
                    className="overflow-hidden rounded-[20px] border border-[#F5F1E8]/20 bg-white text-[#0F2942] shadow-[0_14px_34px_-22px_rgba(3,12,8,0.65)]"
                  >
                    <summary
                      onClick={(event) => {
                        event.preventDefault();
                        setExpandedMonitors((current) => ({
                          ...current,
                          [monitor.id]: !current[monitor.id],
                        }));
                      }}
                      aria-expanded={isOpen}
                      className="flex cursor-pointer list-none items-center justify-between gap-3 bg-[#F8F5EE] px-5 py-4 font-heading text-base font-bold text-[#0F2942] transition-colors hover:bg-[#EFEAE0]"
                    >
                      {monitor.kind === 'COURSE' ? `Curso · ${monitor.name}` : monitor.name}
                      {monitor.kind === 'COURSE' && monitor.eligible === false && (
                        <span className="text-xs font-normal text-[#5A4233]">Patrocínio indisponível</span>
                      )}
                      <ChevronDown
                        className={`h-5 w-5 shrink-0 transition-transform ${
                          isOpen ? 'rotate-180 text-[#2E5B37]' : 'text-[#0F2942]/55'
                        }`}
                      />
                    </summary>

                    {isOpen && (
                      <div className="border-t border-[#0F2942]/10">
                        {/* Class Management Bar */}
                        <div className="space-y-4 border-b border-[#0F2942]/10 bg-[#F8F5EE]/65 p-4 sm:p-5">
                          <form
                            className="flex flex-col gap-2 sm:flex-row"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void createClass(monitor.id);
                            }}
                          >
                            <label className="sr-only" htmlFor={`new-class-${monitor.id}`}>
                              Nome da nova turma
                            </label>
                            <FieldInput
                              id={`new-class-${monitor.id}`}
                              value={newClassNames[monitor.id] ?? ''}
                              onChange={(event) =>
                                setNewClassNames((current) => ({
                                  ...current,
                                  [monitor.id]: event.target.value,
                                }))
                              }
                              maxLength={80}
                              placeholder="Nome da turma"
                              className="min-w-0 flex-1"
                            />
                            <Button
                              type="submit"
                              variant="accent"
                              size="md"
                              disabled={
                                !newClassNames[monitor.id]?.trim() ||
                                classActionBusy === `${monitor.id}:create`
                              }
                              className="w-full shrink-0 sm:w-auto"
                            >
                              <Plus className="h-4 w-4" />
                              {classActionBusy === `${monitor.id}:create` ? 'Criando…' : 'Criar turma'}
                            </Button>
                          </form>

                          {classErrors[monitor.id] && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#B42318]/20 bg-[#FEE4E2] px-3.5 py-2.5 text-sm text-[#B42318]">
                              <p role="alert">{classErrors[monitor.id]}</p>
                              <button
                                type="button"
                                onClick={() => void reload()}
                                className="text-xs font-bold underline"
                              >
                                Tentar carregar novamente
                              </button>
                            </div>
                          )}

                          {monitorClasses.length > 0 && (
                            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                              {monitorClasses.map((item) => (
                                <li
                                  key={item.id}
                                  className="flex min-w-0 items-center gap-2 rounded-xl border border-[#0F2942]/12 bg-white px-3 py-2"
                                >
                                  {editingClass?.monitorId === monitor.id &&
                                  editingClass.classId === item.id ? (
                                    <>
                                      <FieldInput
                                        autoFocus
                                        fieldSize="sm"
                                        value={editingClass.name}
                                        onChange={(event) =>
                                          setEditingClass((current) =>
                                            current ? { ...current, name: event.target.value } : current,
                                          )
                                        }
                                        className="min-w-0 flex-1"
                                      />
                                      <button
                                        type="button"
                                        disabled={
                                          !editingClass.name.trim() ||
                                          classActionBusy === `${monitor.id}:${item.id}`
                                        }
                                        onClick={() => void saveClassName()}
                                        className="min-h-8 rounded-lg px-2 text-xs font-bold text-[#2E5B37] hover:bg-[#E8F3EC] disabled:opacity-50"
                                      >
                                        Salvar
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingClass(null)}
                                        className="min-h-8 rounded-lg px-2 text-xs font-semibold text-[#0F2942]/65 hover:bg-[#F8F5EE]"
                                      >
                                        Cancelar
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <span className="min-w-0 flex-1 truncate text-xs font-bold text-[#0F2942] sm:text-sm">
                                        {item.name}
                                        {item.archivedAt && (
                                          <span className="ml-1.5 text-xs font-normal text-[#0F2942]/50">
                                            Arquivada
                                          </span>
                                        )}
                                      </span>
                                      <Badge variant="brand" className="tabular-nums">
                                        {item.memberCount}
                                      </Badge>
                                      {!item.archivedAt && (
                                        <div className="flex items-center gap-0.5">
                                          <button
                                            type="button"
                                            aria-label={`Renomear ${item.name}`}
                                            onClick={() =>
                                              setEditingClass({
                                                monitorId: monitor.id,
                                                classId: item.id,
                                                name: item.name,
                                              })
                                            }
                                            className="grid h-8 w-8 place-items-center rounded-lg text-[#0F2942]/65 transition-colors hover:bg-[#F8F5EE] hover:text-[#0F2942]"
                                          >
                                            <Pencil className="h-3.5 w-3.5" />
                                          </button>
                                          <button
                                            type="button"
                                            aria-label={`Arquivar ${item.name}`}
                                            disabled={classActionBusy === `${monitor.id}:${item.id}`}
                                            onClick={() => void archiveClass(monitor.id, item.id)}
                                            className="grid h-8 w-8 place-items-center rounded-lg text-[#B42318] transition-colors hover:bg-[#FEE4E2] disabled:opacity-50"
                                          >
                                            <Trash2 className="h-3.5 w-3.5" />
                                          </button>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}

                          <p className="rounded-xl border border-[#2E5B37]/15 bg-[#E8F3EC]/70 px-3.5 py-2.5 text-xs text-[#132E20]">
                            As turmas servem somente para organizar os alunos. A classificação não
                            cria, altera ou remove vagas nem concede acesso ao produto.
                          </p>
                        </div>

                        {/* Filter Toolbar */}
                        <div className="flex flex-col gap-3 border-b border-[#0F2942]/10 bg-white px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5">
                          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
                            <div
                              className="inline-flex self-start rounded-xl border border-[#0F2942]/10 bg-[#F8F5EE] p-1"
                              role="group"
                              aria-label={`Filtrar alunos de ${monitor.name} por plano`}
                            >
                              {(
                                [
                                  { key: 'ALL', label: 'Todos' },
                                  { key: 'MONTHLY', label: 'Mensal' },
                                  { key: 'ANNUAL', label: 'Anual' },
                                ] as const
                              ).map(({ key, label }) => (
                                <button
                                  key={key}
                                  type="button"
                                  aria-pressed={selectedFilter === key}
                                  onClick={() =>
                                    setMonitorIntervalFilters((current) => ({
                                      ...current,
                                      [monitor.id]: key,
                                    }))
                                  }
                                  className={`min-h-9 rounded-lg px-3 text-xs font-bold transition-colors ${
                                    selectedFilter === key
                                      ? 'border border-[#0F2942]/12 bg-white text-[#132E20] shadow-xs'
                                      : 'text-[#0F2942]/60 hover:text-[#0F2942]'
                                  }`}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>

                            <label className="flex items-center gap-2 text-xs font-bold text-[#0F2942]">
                              <span>Turma</span>
                              <FieldSelect
                                fieldSize="sm"
                                aria-label={`Filtrar alunos de ${monitor.name} por turma`}
                                value={selectedClassFilter}
                                onChange={(event) =>
                                  setClassFilters((current) => ({
                                    ...current,
                                    [monitor.id]: event.target.value,
                                  }))
                                }
                                className="w-auto min-w-[140px] max-w-full"
                              >
                                <option value="ALL">Todas</option>
                                <option value="UNASSIGNED">Sem turma</option>
                                {monitorClasses.map((item) => (
                                  <option key={item.id} value={item.id}>
                                    {item.name}
                                    {item.archivedAt ? ' · arquivada' : ''}
                                  </option>
                                ))}
                              </FieldSelect>
                            </label>
                          </div>

                          <span className="text-xs font-bold tabular-nums text-[#0F2942]/70 sm:text-sm">
                            {studentCount} {studentCount === 1 ? 'aluno' : 'alunos'}
                          </span>
                        </div>

                        {/* Grouped Student Tables */}
                        {studentGroups.size === 0 ? (
                          <p className="p-6 text-center text-sm text-[#0F2942]/60">
                            {historyError
                              ? 'Não foi possível carregar os alunos deste produto.'
                              : selectedClassFilter !== 'ALL'
                                ? 'Não há alunos para esta turma.'
                                : 'Ainda não há alunos neste plano.'}
                          </p>
                        ) : (
                          <div className="space-y-4 p-4 sm:p-5">
                            {[...studentGroups.entries()].map(([groupId, group]) => {
                              const selectionKey = `${monitor.id}:${groupId}:${selectedFilter}`;
                              const selectedIds = renewalSelection[selectionKey] ?? [];
                              const canSelect = (seat: SponsoredSeat) =>
                                Boolean(seat.endsAt) &&
                                ['ACTIVE', 'CANCEL_PENDING', 'PAID_UNCLAIMED', 'EXPIRED'].includes(seat.status) &&
                                !recurringEmails.has(seat.email.trim().toLowerCase()) &&
                                !editableBatchByEmail.has(seat.email.trim().toLowerCase());
                              const selected = group.students.filter(({ seat }) => selectedIds.includes(seat.id) && canSelect(seat));
                              const classId = activeClasses.some((item) => item.id === groupId) ? groupId : undefined;
                              return (
                              <section
                                key={groupId}
                                className="overflow-hidden rounded-2xl border border-[#0F2942]/12 bg-white"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#0F2942]/10 bg-[#F8F5EE] px-4 py-2.5">
                                  <h3 className="text-sm font-bold text-[#0F2942]">{group.label}</h3>
                                  <span className="text-xs font-bold tabular-nums text-[#0F2942]/60">
                                    ({group.students.length})
                                  </span>
                                  {selected.length > 0 && (
                                    <Button variant="accent" size="sm" onClick={() => {
                                      const first = selected[0];
                                      if (first) openRenewal(first.batch, selected.map(({ seat }) => seat), classId);
                                    }}>
                                      Renovar selecionados ({selected.length})
                                    </Button>
                                  )}
                                </div>

                                <div className="overflow-x-auto">
                                  <table className="w-full min-w-[780px] border-collapse text-left text-xs sm:text-sm">
                                    <thead>
                                      <tr className="border-b border-[#0F2942]/10 bg-white text-[11px] font-bold uppercase tracking-wider text-[#0F2942]/55">
                                        <th scope="col" className="px-4 py-2.5">
                                          Aluno
                                        </th>
                                        <th scope="col" className="px-3 py-2.5">
                                          Status
                                        </th>
                                        <th scope="col" className="px-3 py-2.5">
                                          Plano
                                        </th>
                                        <th scope="col" className="px-3 py-2.5">
                                          Acesso até
                                        </th>
                                        <th scope="col" className="px-3 py-2.5">
                                          Turma
                                        </th>
                                        <th scope="col" className="px-4 py-2.5 text-right">
                                          Ação
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[#0F2942]/10">
                                      {group.students.map(({ batch, seat }) => {
                                        const isExpired = Boolean(
                                          seat.endsAt && new Date(seat.endsAt).getTime() <= Date.now(),
                                        );
                                        const futurePeriod = seat.startsAt && Date.parse(seat.startsAt) > now;
                                        let statusLabel = seatStatus[seat.status] ?? seat.status;
                                        let badgeVariant: 'danger' | 'warning' | 'success' | 'neutral' = 'neutral';
                                        if (seat.status === 'REVOKED') {
                                          statusLabel = 'Revogado';
                                          badgeVariant = 'danger';
                                        } else if (futurePeriod) {
                                          statusLabel = 'Acesso futuro';
                                        } else if (isExpired) {
                                          statusLabel = 'Expirado';
                                          badgeVariant = 'danger';
                                        } else if (seat.status === 'PAID_UNCLAIMED') {
                                          statusLabel = 'Pago · aguardando vínculo';
                                          badgeVariant = 'warning';
                                        } else if (seat.status === 'ACTIVE') {
                                          statusLabel = 'Vinculado · acesso ativo';
                                          badgeVariant = 'success';
                                        }
                                        const editableBatch = editableBatchByEmail.get(seat.email.trim().toLowerCase());
                                        const canCancelRenewal =
                                          batch.interval === 'MONTHLY' &&
                                          batch.billingType === 'CREDIT_CARD' &&
                                          batch.status === 'ACTIVE' &&
                                          batch.seats[0]?.id === seat.id;
                                        const memberBusy =
                                          memberActionBusy === `${monitor.id}:${seat.email.toLowerCase()}`;

                                        return (
                                          <tr
                                            key={seat.id}
                                            className="bg-white transition-colors hover:bg-[#F8F5EE]/75"
                                          >
                                            <td className="max-w-[260px] px-4 py-3">
                                              <span className="block break-all font-semibold text-[#0F2942]">
                                                {seat.email}
                                              </span>
                                              {recurringEmails.has(seat.email.trim().toLowerCase()) ? (
                                                <span className="mt-1 block text-xs text-[#0F2942]/70">
                                                  Cobrança recorrente no cartão. Renovação manual indisponível.
                                                </span>
                                              ) : canSelect(seat) && (
                                                <label className="mt-1 flex items-center gap-2 text-xs text-[#0F2942]/80">
                                                  <input
                                                    type="checkbox"
                                                    checked={selectedIds.includes(seat.id)}
                                                    aria-label={`Selecionar ${seat.email} para renovar`}
                                                    onChange={(event) => {
                                                      const checked = event.target.checked;
                                                      setRenewalSelection((current) => {
                                                        const ids = current[selectionKey] ?? [];
                                                        return { ...current, [selectionKey]: checked ? [...ids, seat.id] : ids.filter((id) => id !== seat.id) };
                                                      });
                                                    }}
                                                  />
                                                  Selecionar para renovar
                                                </label>
                                              )}
                                              {seat.studentName && (
                                                <span className="mt-0.5 block text-xs text-[#0F2942]/60">
                                                  {seat.studentName}
                                                </span>
                                              )}
                                            </td>
                                            <td className="px-3 py-3">
                                              <Badge variant={badgeVariant} dot>
                                                {statusLabel}
                                              </Badge>
                                            </td>
                                            <td className="px-3 py-3 font-medium text-[#0F2942]/80">
                                              {batch.interval === 'MONTHLY' ? 'Mensal' : 'Anual · 12 meses'}
                                            </td>
                                            <td className="px-3 py-3 tabular-nums text-[#0F2942]/80">
                                              <div className="flex flex-wrap items-center gap-2">
                                                <span>
                                                  {seat.endsAt
                                                    ? formatDate(seat.endsAt)
                                                    : [
                                                          'PENDING_PAYMENT',
                                                          'CHECKOUT_PENDING',
                                                          'CHECKOUT_PAID_PENDING_PAYMENT',
                                                        ].includes(seat.status)
                                                      ? 'Aguardando pagamento'
                                                      : 'Data indisponível'}
                                                </span>
                                                {isExpired && canSelect(seat) && (
                                                  <Button
                                                    variant="accent"
                                                    size="sm"
                                                    onClick={() => openRenewal(batch, [seat], classId)}
                                                  >
                                                    Comprar novamente
                                                  </Button>
                                                )}
                                              </div>
                                            </td>
                                            <td className="px-3 py-3">
                                              <FieldSelect
                                                fieldSize="sm"
                                                aria-label={`Turma de ${seat.email}`}
                                                value={seat.classId ?? ''}
                                                disabled={memberBusy}
                                                onChange={(event) =>
                                                  void changeMemberClass(
                                                    monitor.id,
                                                    seat.email,
                                                    seat.classId ?? null,
                                                    event.target.value,
                                                  )
                                                }
                                                className="max-w-[176px]"
                                              >
                                                <option value="">Sem turma</option>
                                                {activeClasses.map((item) => (
                                                  <option key={item.id} value={item.id}>
                                                    {item.name}
                                                  </option>
                                                ))}
                                              </FieldSelect>
                                            </td>
                                            <td className="px-4 py-3 text-right">
                                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                                {editableBatch && (
                                                  <Button
                                                    variant="secondary"
                                                    size="sm"
                                                    onClick={() => {
                                                      setEditingBatchId(editableBatch.id);
                                                      setEditModalTab('emails');
                                                      setEditingEmailsText(
                                                        editableBatch.seats.map((item) => item.email).join('\n'),
                                                      );
                                                    }}
                                                  >
                                                    <Pencil className="h-3.5 w-3.5" />
                                                    Editar alunos
                                                  </Button>
                                                )}
                                                {canCancelRenewal && (
                                                  <Button
                                                    variant="dangerSoft"
                                                    size="sm"
                                                    disabled={cancellingId === batch.id}
                                                    onClick={() => void cancelBatch(batch.id)}
                                                  >
                                                    {cancellingId === batch.id ? (
                                                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                                                    ) : (
                                                      <XCircle className="h-3.5 w-3.5" />
                                                    )}
                                                    Cancelar renovação
                                                  </Button>
                                                )}
                                                {!editableBatch && !canCancelRenewal && (
                                                  <span className="text-xs text-[#0F2942]/35">—</span>
                                                )}
                                              </div>
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              </section>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </details>
                );
              })}
            </div>
          )}
        </section>

        {/* MODAL 1: EDITAR ALUNOS (Espresso · size="lg") */}
        <Modal
          open={Boolean(editingBatch)}
          onClose={() => setEditingBatchId(null)}
          labelledBy="sponsored-edit-title"
          size="lg"
          closeDisabled={Boolean(editingBatch && updatingBatchId === editingBatch.id)}
        >
          {editingBatch && (
            <>
              <ModalHeader
                titleId="sponsored-edit-title"
                eyebrow={<Badge variant="espresso">Lote pendente</Badge>}
                title="Editar alunos"
                subtitle={`${editingBatch.monitorName} · ${
                  editingBatch.interval === 'MONTHLY' ? 'Mensal' : 'Anual · 12 meses'
                } · ${editingBatch.billingType === 'PIX' ? 'Pix' : 'Cartão de crédito'}`}
                onClose={() => setEditingBatchId(null)}
                closeDisabled={updatingBatchId === editingBatch.id}
              />
              <ModalTabs
                ariaLabel="Abas da edição do lote"
                activeTab={editModalTab}
                onChange={setEditModalTab}
                tabs={[
                  { id: 'emails', label: 'Editar e-mails' },
                  { id: 'students', label: `Alunos no lote (${editingBatch.seats.length})` },
                ]}
              />
              <ModalBody>
                {editModalTab === 'emails' ? (
                  <label className="block text-sm font-bold text-[#F5F1E8]">
                    E-mails dos alunos
                    <FieldTextarea
                      tone="espresso"
                      value={editingEmailsText}
                      onChange={(event) => setEditingEmailsText(event.target.value)}
                      rows={5}
                      placeholder="aluno@email.com"
                      className="mt-2"
                    />
                    <span className="mt-2 block text-xs font-normal text-[#D2C2AE]">
                      Informe um e-mail por linha. Ao salvar, calcularemos a nova cotação antes de
                      reabrir o pagamento.
                    </span>
                  </label>
                ) : (
                  <div className="space-y-2.5">
                    {editingBatch.seats.map((seat) => (
                      <div
                        key={seat.id}
                        className="flex items-center gap-3 rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-3.5"
                      >
                        <div
                          aria-hidden="true"
                          className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#2E5B37] text-sm font-bold text-white"
                        >
                          {seat.studentName?.trim().charAt(0).toUpperCase() ||
                            seat.email.charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-bold text-[#F5F1E8]">
                            {seat.studentName || 'Aluno sem nome cadastrado'}
                          </p>
                          <p className="break-all text-xs text-[#D2C2AE]">{seat.email}</p>
                          <p className="mt-1 text-xs text-[#D2C2AE]/85">
                            {seat.status === 'ACTIVE'
                              ? 'Vinculado · acesso ativo'
                              : seat.status === 'PAID_UNCLAIMED'
                                ? 'Pago · aguardando vínculo'
                                : seatStatus[seat.status] ?? seat.status}{' '}
                            · {seat.endsAt ? `Acesso até ${formatDate(seat.endsAt)}` : 'Sem data de término'}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </ModalBody>
              <ModalFooter>
                <Button
                  variant="modalSecondary"
                  size="md"
                  disabled={updatingBatchId === editingBatch.id}
                  onClick={() => setEditingBatchId(null)}
                  className="w-full sm:w-auto"
                >
                  Fechar
                </Button>
                <Button
                  variant="modalPrimary"
                  size="md"
                  disabled={updatingBatchId === editingBatch.id}
                  onClick={() => void updatePendingBatch(editingBatch)}
                  className="w-full sm:w-auto"
                >
                  {updatingBatchId === editingBatch.id ? 'Atualizando…' : 'Salvar e continuar pagamento'}
                </Button>
              </ModalFooter>
            </>
          )}
        </Modal>

        {/* MODAL 2: RENOVAR ACESSO (Espresso · size="md") */}
        <Modal
          open={Boolean(renewalTarget)}
          onClose={() => setRenewalTarget(null)}
          labelledBy="sponsored-renewal-title"
          size="md"
          closeDisabled={Boolean(renewalTarget?.busy)}
        >
          {renewalTarget && (
            <>
              <ModalHeader
                titleId="sponsored-renewal-title"
                eyebrow={<Badge variant="espresso">Vagas patrocinadas</Badge>}
                title="Renovar acesso"
                subtitle={renewalTarget.batch.monitorName}
                onClose={() => setRenewalTarget(null)}
                closeDisabled={renewalTarget.busy}
              />
              <ModalBody>
                <p className="text-xs leading-relaxed text-[#D2C2AE]">
                  O novo período começa no vencimento vigente. Para acessos já vencidos, começa após a confirmação do pagamento.
                </p>
                <div className="text-sm text-[#F5F1E8]">
                  <p>Turma: {classesByMonitor[batchProductKey(renewalTarget.batch)]?.find((item) => item.id === renewalTarget.classId)?.name ?? 'Sem turma'}</p>
                  <ul className="mt-2 max-h-40 list-disc space-y-1 overflow-auto pl-5">
                    {renewalTarget.seats.map((seat) => (
                      <li key={seat.id} className="break-all">
                        {seat.email}{seat.endsAt ? ` · vencimento: ${formatDate(seat.endsAt)}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>

                <fieldset>
                  <legend className="mb-2 text-sm font-bold text-[#F5F1E8]">Período</legend>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {(['MONTHLY', 'ANNUAL'] as const).map((value) => {
                      const available =
                        value === 'MONTHLY' || renewalTarget.batch.courseId ||
                        Boolean(
                          monitors.find((item) => item.id === batchProductKey(renewalTarget.batch))
                            ?.annualPriceCents,
                        );
                      const isSelected = renewalTarget.interval === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          disabled={!available || renewalTarget.busy}
                          aria-pressed={isSelected}
                          onClick={() =>
                            setRenewalTarget((current) =>
                              current ? { ...current, interval: value, quote: null, error: null } : current,
                            )
                          }
                          className={`min-h-11 rounded-2xl border-[1.5px] px-3.5 py-2.5 text-sm font-bold transition-colors disabled:opacity-45 ${
                            isSelected
                              ? 'border-[#76D69B] bg-[#22382B] text-white'
                              : 'border-[#6A5243] bg-[#32261E] text-[#F5F1E8] hover:bg-[#3D2E24]'
                          }`}
                        >
                          {value === 'MONTHLY' ? 'Mensal · 1 mês' : 'Anual · 12 meses'}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>

                <fieldset>
                  <legend className="mb-2 text-sm font-bold text-[#F5F1E8]">
                    Forma de pagamento
                  </legend>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {(['PIX', 'CREDIT_CARD'] as const).map((value) => {
                      const isSelected = renewalTarget.billingType === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          disabled={renewalTarget.busy}
                          aria-pressed={isSelected}
                          onClick={() =>
                            setRenewalTarget((current) =>
                              current
                                ? { ...current, billingType: value, quote: null, error: null }
                                : current,
                            )
                          }
                          className={`min-h-11 rounded-2xl border-[1.5px] px-3.5 py-2.5 text-sm font-bold transition-colors disabled:opacity-45 ${
                            isSelected
                              ? 'border-[#76D69B] bg-[#22382B] text-white'
                              : 'border-[#6A5243] bg-[#32261E] text-[#F5F1E8] hover:bg-[#3D2E24]'
                          }`}
                        >
                          {value === 'PIX' ? 'Pix' : 'Cartão de crédito'}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>

                {renewalTarget.quote && (
                  <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-4 text-sm">
                    <p className="text-[#D2C2AE]">
                      {renewalTarget.quote.interval === 'MONTHLY'
                        ? 'Acesso mensal · 1 mês'
                        : 'Acesso anual · 12 meses'}
                    </p>
                    <p className="mt-2 font-heading text-lg font-extrabold tabular-nums text-[#76D69B]">
                      Total: {money(renewalTarget.quote.totalAmountCents)}
                    </p>
                    {renewalTarget.billingType === 'CREDIT_CARD' &&
                      renewalTarget.interval === 'MONTHLY' && (
                        <p className="mt-1 text-xs text-[#D2C2AE]">
                          A cobrança no cartão será recorrente mensalmente.
                        </p>
                      )}
                  </div>
                )}

                {renewalTarget.error && (
                  <p
                    role="alert"
                    className="rounded-xl border border-[#F04438]/40 bg-[#4A1D1B] p-3 text-sm font-medium text-[#FEE4E2]"
                  >
                    {renewalTarget.error}
                  </p>
                )}
              </ModalBody>
              <ModalFooter>
                <Button
                  variant="modalSecondary"
                  size="md"
                  disabled={renewalTarget.busy}
                  onClick={() => setRenewalTarget(null)}
                  className="w-full sm:w-auto"
                >
                  Fechar
                </Button>
                {renewalTarget.quote ? (
                  <Button
                    variant="modalPrimary"
                    size="md"
                    disabled={renewalTarget.busy}
                    onClick={() => void checkoutRenewal()}
                    className="w-full sm:w-auto"
                  >
                    {renewalTarget.busy ? 'Abrindo pagamento…' : 'Ir para pagamento'}
                  </Button>
                ) : (
                  <Button
                    variant="modalPrimary"
                    size="md"
                    disabled={renewalTarget.busy}
                    onClick={() => void quoteRenewal()}
                    className="w-full sm:w-auto"
                  >
                    {renewalTarget.busy ? 'Calculando…' : 'Calcular valor'}
                  </Button>
                )}
              </ModalFooter>
            </>
          )}
        </Modal>
      </main>
    </div>
  );
}
