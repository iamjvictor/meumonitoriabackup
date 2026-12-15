'use client';
/* eslint-disable react-hooks/set-state-in-effect, @typescript-eslint/no-explicit-any -- controller legado preservado durante a migração arquitetural. */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Bot,
  BrainCircuit,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  DollarSign,
  ExternalLink,
  FileText,
  Globe,
  GraduationCap,
  HelpCircle,
  House,
  Loader2,
  Lock,
  MessageSquareWarning,
  Pencil,
  Plus,
  TrendingUp,
  Trophy,
  UserMinus,
  Users,
} from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui';
import { OptimizedImage } from '@/shared';
import { TeacherProfile } from '../services/TeacherProfileService';
import type { MonitorDraft } from './TeacherMonitorCreationModal';
import { TeacherMonitorService, TeacherMonitor } from '../services/TeacherMonitorService';
import { TeacherSessionError } from '../services/TeacherSessionError';
import { TeacherOnboardingBanner } from './TeacherOnboardingBanner';
import type { ReportedQuestionNotification } from './TeacherHeader';
import { TeacherMonitorRankingView } from './TeacherMonitorRankingView';
import { TeacherPaymentAccountPanel } from './TeacherPaymentAccountPanel';
import type { PaymentAccount } from '../services/TeacherPaymentAccountService';
import {
  TeacherStudentService,
  type TeacherStudentSubscription,
} from '../services/TeacherStudentService';
import { calculateTeacherDashboardMetrics } from '../utils/dashboard-metrics';
import { TeacherIntelligencePanel } from './intelligence/TeacherIntelligencePanel';

const TeacherMonitorCreationModal = dynamic(
  () => import('./TeacherMonitorCreationModal').then((module) => module.TeacherMonitorCreationModal),
  { ssr: false, loading: () => null },
);

type DashboardTab = 'overview' | 'students' | 'intelligence' | 'ranking';

interface TeacherDashboardOverviewProps {
  teacher: TeacherProfile | null;
  hasProfile: boolean;
  onOpenOnboarding: () => void;
  onReportedQuestionsChange?: (notifications: ReportedQuestionNotification[]) => void;
  reportedQuestions?: ReportedQuestionNotification[];
  activeTab?: DashboardTab;
  onActiveTabChange?: (tab: DashboardTab) => void;
  onActiveStudentCountChange?: (count: number) => void;
  onPaymentPendingChange?: (pending: boolean) => void;
  hideInlineTabs?: boolean;
}

export function TeacherDashboardOverviewSkeleton() {
  return (
    <div
      data-testid="teacher-dashboard-skeleton"
      aria-busy="true"
      aria-label="Carregando painel do professor"
      className="space-y-6"
    >
      {/* Liquid Glass Hero Skeleton */}
      <div className="relative w-full overflow-hidden rounded-[28px] border border-white/65 bg-gradient-to-br from-[#FFFDF8]/50 via-[#F2ECE0]/35 to-[#112E1F]/40 p-5 shadow-[inset_0_2px_0_rgba(255,255,255,0.78),0_26px_54px_-18px_rgba(10,28,18,0.36)] backdrop-blur-2xl sm:p-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 items-stretch gap-5 lg:gap-6">
          <div className="flex min-w-0 flex-col justify-between gap-5 px-1 py-1.5 md:col-span-2 lg:col-span-6 xl:col-span-7">
            <div className="space-y-4">
              <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-5">
                <div className="h-20 w-20 shrink-0 animate-pulse rounded-full bg-[#132E20]/15" />
                <div className="w-full min-w-0 flex-1 space-y-2.5">
                  <div className="flex items-center gap-2">
                    <div className="h-3.5 w-32 animate-pulse rounded-full bg-[#1B4332]/15" />
                    <div className="h-5 w-24 animate-pulse rounded-full bg-[#2E5B37]/15" />
                  </div>
                  <div className="h-7 w-56 max-w-full animate-pulse rounded-xl bg-[#132E20]/15" />
                  <div className="h-3.5 w-72 max-w-full animate-pulse rounded-lg bg-[#3E2B20]/12" />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="h-11 w-28 animate-pulse rounded-xl bg-[#F8F2E7]/85" />
                <div className="h-11 w-36 animate-pulse rounded-xl bg-[#2E5B37]/15" />
              </div>
            </div>
            <div className="h-16 w-full animate-pulse rounded-[18px] border border-[#3E2B20]/10 bg-[#FFFAF0]/60" />
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-4 rounded-[22px] border border-white/25 bg-gradient-to-br from-[#0D2418]/85 to-[#091911]/92 p-5 md:col-span-2 lg:col-span-6 xl:col-span-5">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="h-3.5 w-32 animate-pulse rounded bg-white/15" />
                <div className="h-9 w-40 animate-pulse rounded-xl bg-white/20" />
              </div>
              <div className="h-3.5 w-4/5 animate-pulse rounded bg-white/12" />
              <div className="h-12 w-full animate-pulse rounded-2xl bg-white/10" />
            </div>
            <div className="space-y-2.5 border-t border-white/15 pt-4">
              <div className="h-3 w-36 animate-pulse rounded bg-white/15" />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="h-[74px] animate-pulse rounded-xl bg-white/10" />
                <div className="h-[74px] animate-pulse rounded-xl bg-white/10" />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 4 KPI Skeleton Cards */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Card key={index} variant="kpi" padding="md">
            <div className="flex items-start justify-between gap-2">
              <div className="h-3.5 w-28 animate-pulse rounded bg-[#3E2B20]/12" />
              <div className="h-9 w-9 shrink-0 animate-pulse rounded-xl bg-[#2E5B37]/12" />
            </div>
            <div className="mt-1 h-7 w-20 animate-pulse rounded-lg bg-[#2C1E16]/14" />
            <div className="h-3.5 w-36 animate-pulse rounded bg-[#3E2B20]/10" />
          </Card>
        ))}
      </div>

      {/* Main Grid Skeleton */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="min-w-0 space-y-3.5 xl:col-span-2">
          <div className="glass-surface-warm flex items-center justify-between gap-3 rounded-2xl px-4 py-3">
            <div className="space-y-1.5">
              <div className="h-4 w-44 animate-pulse rounded bg-[#2C1E16]/14" />
              <div className="h-3 w-56 animate-pulse rounded bg-[#3E2B20]/10" />
            </div>
            <div className="h-6 w-12 animate-pulse rounded-full bg-[#2E5B37]/14" />
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {Array.from({ length: 2 }, (_, index) => (
              <div
                key={index}
                className="glass-surface-warm flex min-h-[168px] flex-col justify-between gap-4 rounded-[20px] p-5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="h-10 w-10 animate-pulse rounded-xl bg-[#2E5B37]/14" />
                  <div className="h-6 w-20 animate-pulse rounded-full bg-[#3E2B20]/10" />
                </div>
                <div className="space-y-2">
                  <div className="h-5 w-40 animate-pulse rounded bg-[#2C1E16]/14" />
                  <div className="h-3.5 w-28 animate-pulse rounded bg-[#3E2B20]/10" />
                </div>
                <div className="h-3.5 w-24 animate-pulse rounded bg-[#2E5B37]/14" />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-4">
          <Card variant="dark" padding="md" className="space-y-3">
            <div className="h-3 w-28 animate-pulse rounded bg-white/15" />
            <div className="space-y-2">
              <div className="h-11 w-full animate-pulse rounded-xl bg-white/10" />
              <div className="h-11 w-full animate-pulse rounded-xl bg-white/10" />
              <div className="h-11 w-full animate-pulse rounded-xl bg-white/10" />
            </div>
          </Card>
          <Card variant="glass" padding="md" className="space-y-3">
            <div className="flex items-center gap-2.5">
              <div className="h-8 w-8 animate-pulse rounded-xl bg-[#2E5B37]/14" />
              <div className="h-4 w-40 animate-pulse rounded bg-[#2C1E16]/14" />
            </div>
            <div className="h-3.5 w-full animate-pulse rounded bg-[#3E2B20]/10" />
            <div className="h-10 w-full animate-pulse rounded-xl bg-[#3E2B20]/10" />
          </Card>
        </div>
      </div>
    </div>
  );
}

export const TeacherDashboardOverview: React.FC<TeacherDashboardOverviewProps> = ({
  teacher,
  hasProfile,
  onOpenOnboarding,
  onReportedQuestionsChange,
  reportedQuestions = [],
  activeTab: controlledTab,
  onActiveTabChange,
  onActiveStudentCountChange,
  onPaymentPendingChange,
  hideInlineTabs = false,
}) => {
  const router = useRouter();
  const [internalTab, setInternalTab] = useState<DashboardTab>('overview');
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = useCallback(
    (tab: DashboardTab) => {
      setInternalTab(tab);
      onActiveTabChange?.(tab);
    },
    [onActiveTabChange],
  );

  const [isMonitorCreationOpen, setIsMonitorCreationOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [monitors, setMonitors] = useState<TeacherMonitor[]>([]);
  const [loadingMonitors, setLoadingMonitors] = useState<boolean>(true);
  const [monitorLoadError, setMonitorLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [paymentAccount, setPaymentAccount] = useState<PaymentAccount | null>(null);
  const [paymentAccountLoaded, setPaymentAccountLoaded] = useState(false);
  const [isPaymentAccountFormOpen, setIsPaymentAccountFormOpen] = useState(false);
  const [studentSubscriptions, setStudentSubscriptions] = useState<TeacherStudentSubscription[]>([]);
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [studentLoadError, setStudentLoadError] = useState<string | null>(null);

  const baseUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');
  const publicUrl = `${baseUrl}/p/${teacher?.pageSlug || teacher?.username || 'prof-demo'}`;
  const displayName = teacher?.fullName?.trim() || 'Professor';
  const isProfileActive = teacher?.status === 'active';
  const isPaymentAccountEligible = Boolean(
    paymentAccount &&
      paymentAccount.status.toUpperCase() !== 'SUSPENDED' &&
      (paymentAccount.status.toUpperCase() === 'APPROVED' ||
        paymentAccount.generalStatus?.toUpperCase() === 'APPROVED'),
  );
  const paymentAccountStatus = paymentAccount?.status.toUpperCase() ?? null;
  const paymentAccountNeedsCorrection =
    paymentAccountStatus === 'REJECTED' || paymentAccountStatus === 'SUSPENDED';
  const canCreateProducts = hasProfile;

  const focusPaymentAccount = useCallback(() => {
    document
      .getElementById('teacher-payment-account')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  const openPaymentAccountFlow = useCallback(() => {
    setIsPaymentAccountFormOpen(true);
    focusPaymentAccount();
  }, [focusPaymentAccount]);

  const openMonitorCreation = useCallback(() => {
    if (canCreateProducts) setIsMonitorCreationOpen(true);
    else onOpenOnboarding();
  }, [canCreateProducts, onOpenOnboarding]);

  const handleCopyLink = () => {
    navigator.clipboard.writeText(publicUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleMonitorCreated = async (monitor: MonitorDraft) => {
    try {
      const savedMonitor = await TeacherMonitorService.createDraft(monitor);
      setMonitors((current) => [
        savedMonitor,
        ...current.filter((item) => item.id !== savedMonitor.id),
      ]);
      router.push(`/professor/monitores/${savedMonitor.id}`);
    } catch (err) {
      if (err instanceof TeacherSessionError) {
        router.replace('/?login=true&perfil=professor&session=expired');
        return;
      }
      throw err;
    }
  };

  useEffect(() => {
    if (!hasProfile) {
      setMonitors([]);
      onReportedQuestionsChange?.([]);
      setLoadingMonitors(false);
      return;
    }

    let isCurrent = true;
    setLoadingMonitors(true);
    setMonitorLoadError(null);
    TeacherMonitorService.listMine()
      .then((result) => {
        if (isCurrent) {
          setMonitors(result);
          onReportedQuestionsChange?.(
            result.flatMap((monitor) =>
              monitor.reportedQuestionIds.map((questionId) => ({
                monitorId: monitor.id,
                monitorName: monitor.name,
                questionId,
              })),
            ),
          );
        }
      })
      .catch((error) => {
        if (error instanceof TeacherSessionError) {
          router.replace('/?login=true&perfil=professor&session=expired');
          return;
        }
        console.warn('Não foi possível carregar os Monitores de IA:', error);
        if (isCurrent) {
          setMonitorLoadError(
            error instanceof Error ? error.message : 'Não foi possível carregar os monitores.',
          );
        }
      })
      .finally(() => {
        if (isCurrent) setLoadingMonitors(false);
      });

    return () => {
      isCurrent = false;
    };
  }, [hasProfile, onReportedQuestionsChange, router]);

  useEffect(() => {
    if (!isProfileActive) {
      setStudentSubscriptions([]);
      setStudentLoadError(null);
      setLoadingStudents(false);
      return;
    }

    let isCurrent = true;
    setLoadingStudents(true);
    setStudentLoadError(null);
    TeacherStudentService.listMine()
      .then((result) => {
        if (isCurrent) setStudentSubscriptions(result);
      })
      .catch((error) => {
        if (error instanceof TeacherSessionError) {
          router.replace('/?login=true&perfil=professor&session=expired');
          return;
        }
        if (isCurrent) {
          setStudentLoadError(
            error instanceof Error ? error.message : 'Não foi possível carregar os alunos.',
          );
        }
      })
      .finally(() => {
        if (isCurrent) setLoadingStudents(false);
      });

    return () => {
      isCurrent = false;
    };
  }, [isProfileActive, router]);

  const publishedCount = monitors.filter((m) => m.status === 'PUBLISHED').length;
  const hasPublishedAgent = publishedCount > 0;
  const draftCount = monitors.filter((m) => m.status === 'DRAFT' || !m.status).length;
  const hasCreatedProducts = monitors.length > 0 || Boolean((teacher as any)?.hasProducts);

  const {
    activeStudentCount,
    activeSubscriptionsCount,
    activeMonthlyPayoutCents,
    monthlyCancellationsCount,
    materialsCount,
  } = calculateTeacherDashboardMetrics(studentSubscriptions, monitors);

  useEffect(() => {
    onActiveStudentCountChange?.(activeStudentCount);
  }, [activeStudentCount, onActiveStudentCountChange]);

  useEffect(() => {
    onPaymentPendingChange?.(hasProfile && paymentAccountLoaded && !isPaymentAccountEligible);
  }, [hasProfile, paymentAccountLoaded, isPaymentAccountEligible, onPaymentPendingChange]);

  const formatCurrency = (cents: number) =>
    new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
  const formatDate = (date: string | null | undefined) =>
    date
      ? new Intl.DateTimeFormat('pt-BR', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }).format(new Date(date))
      : '—';

  const renderStatusBadge = (status: string) => {
    switch (status?.toUpperCase()) {
      case 'PUBLISHED':
        return (
          <Badge variant="success" dot>
            Publicado
          </Badge>
        );
      case 'READY_TO_PUBLISH':
        return (
          <Badge variant="brand" dot>
            Pronto p/ publicar
          </Badge>
        );
      case 'PAUSED':
        return <Badge variant="neutral">Pausado</Badge>;
      default:
        return (
          <Badge variant="warning" dot>
            Rascunho
          </Badge>
        );
    }
  };

  const metrics: Array<{
    title: string;
    value: React.ReactNode;
    change: React.ReactNode;
    icon: React.ElementType;
    iconBg: string;
    valueClass?: string;
  }> = [
    {
      title: 'Alunos Ativos',
      value: loadingStudents ? (
        <span className="inline-block h-7 w-12 animate-pulse rounded-lg bg-[#2C1E16]/14 align-middle" />
      ) : (
        String(activeStudentCount)
      ),
      change: loadingStudents ? (
        <span className="inline-block h-3.5 w-28 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
      ) : (
        `${studentSubscriptions.length} assinatura${studentSubscriptions.length === 1 ? '' : 's'} ativa${studentSubscriptions.length === 1 ? '' : 's'}`
      ),
      icon: Users,
      iconBg: 'bg-[#2E5B37]/14 text-[#1B4332]',
    },
    {
      title: 'Agentes de Estudo',
      value: loadingMonitors ? (
        <span className="inline-block h-7 w-16 animate-pulse rounded-lg bg-[#2C1E16]/14 align-middle" />
      ) : (
        `${monitors.length} / 3`
      ),
      change: loadingMonitors ? (
        <span className="inline-block h-3.5 w-32 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
      ) : publishedCount > 0 ? (
        `${publishedCount} publicado${publishedCount === 1 ? '' : 's'}${draftCount > 0 ? `, ${draftCount} rascunho` : ''}`
      ) : monitors.length > 0 ? (
        `${monitors.length} ${monitors.length === 1 ? 'rascunho criado' : 'rascunhos criados'}`
      ) : (
        'Prontos para criar'
      ),
      icon: Bot,
      iconBg: 'bg-[#3E2B20]/12 text-[#3E2B20]',
    },
    {
      title: 'Materiais & Questões',
      value: loadingMonitors ? (
        <span className="inline-block h-7 w-12 animate-pulse rounded-lg bg-[#2C1E16]/14 align-middle" />
      ) : (
        String(materialsCount)
      ),
      change: loadingMonitors ? (
        <span className="inline-block h-3.5 w-36 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
      ) : (
        'Itens de estudo publicados'
      ),
      icon: FileText,
      iconBg: 'bg-[#3E2B20]/12 text-[#5A4233]',
    },
    {
      title: 'Repasse Mensal Est.',
      value: loadingStudents ? (
        <span className="inline-block h-7 w-24 animate-pulse rounded-lg bg-[#163C22]/15 align-middle" />
      ) : (
        formatCurrency(activeMonthlyPayoutCents)
      ),
      change: loadingStudents ? (
        <span className="inline-block h-3.5 w-40 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
      ) : (
        'Previsão de repasse das assinaturas ativas'
      ),
      icon: DollarSign,
      iconBg: 'bg-[#2E5B37]/14 text-[#1B4332]',
      valueClass: 'text-[#163C22]',
    },
  ];

  const setupModules = [
    {
      step: '01',
      title: 'Completar Perfil do Professor',
      description:
        'Preencha suas informações pessoais, foto, username e biografia profissional para divulgar sua marca.',
      status: hasProfile ? 'Concluído' : 'Pendente',
      isCompleted: hasProfile,
      actionText: hasProfile ? 'Editar Perfil' : 'Completar Perfil',
      onClick: onOpenOnboarding,
    },
    {
      step: '02',
      title: 'Configurar Conta de Recebimento',
      description: paymentAccountNeedsCorrection
        ? paymentAccount?.rejectionReason ||
          'A conta precisa ser regularizada antes de liberar seus produtos.'
        : 'Cadastre sua conta de recebimento no Asaas para habilitar os repasses. Você já pode criar monitores; a aprovação é necessária para receber vendas.',
      status: isPaymentAccountEligible
        ? 'Aprovado'
        : paymentAccountNeedsCorrection
          ? paymentAccountStatus === 'SUSPENDED'
            ? 'Suspenso'
            : 'Requer correção'
          : paymentAccount
            ? 'Em Análise'
            : 'Pendente',
      isCompleted: isPaymentAccountEligible,
      inReview: Boolean(paymentAccount) && !isPaymentAccountEligible,
      actionText: isPaymentAccountEligible ? 'Ver Recebimento' : 'Configurar Recebimento',
      onClick: openPaymentAccountFlow,
    },
    {
      step: '03',
      title: 'Análise e Aprovação do Perfil',
      description:
        'Após preencher o perfil, nossa equipe faz a verificação dos dados para aprovar sua conta na plataforma.',
      status:
        teacher?.status === 'active'
          ? 'Perfil Aprovado'
          : hasProfile
            ? 'Em Análise'
            : 'Aguardando Perfil',
      isCompleted: teacher?.status === 'active',
      inReview: hasProfile && teacher?.status === 'pending',
      actionText: teacher?.status === 'active' ? 'Status: Aprovado' : 'Aguardando Aprovação',
      disabled: true,
    },
    {
      step: '04',
      title: 'Criar Seu Produto & Assistente IA',
      description:
        'Crie e organize seus monitores como rascunho. Para publicar, o perfil e a conta de recebimento precisam estar aprovados.',
      status: canCreateProducts
        ? hasCreatedProducts
          ? 'Concluído'
          : 'Liberado para Criar'
        : 'Bloqueado',
      isCompleted: canCreateProducts && hasCreatedProducts,
      isLocked: !canCreateProducts,
      actionText: canCreateProducts
        ? hasCreatedProducts
          ? 'Ver Produtos'
          : 'Criar Novo Produto'
        : 'Bloqueado',
      onClick: openMonitorCreation,
    },
  ];

  const showPaymentExtension = hasProfile && !isPaymentAccountEligible;
  const showLiquidHero = !loadingMonitors && !monitorLoadError && hasPublishedAgent;

  const renderUtilityActions = (insideHero: boolean) => (
    <div className="flex flex-wrap items-center gap-2.5">
      {/* Notifications Dropdown */}
      <div className={insideHero ? 'relative' : 'relative hidden lg:block'}>
        <button
          type="button"
          aria-label={
            reportedQuestions.length > 0
              ? `${reportedQuestions.length} questão(ões) reportada(s)`
              : 'Avisos'
          }
          aria-expanded={isNotificationsOpen}
          onClick={() => setIsNotificationsOpen((current) => !current)}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-[#2E5B37]/25 bg-[#F8F2E7]/90 px-4 text-xs font-bold text-[#2E5B37] shadow-xs transition-colors hover:border-[#2E5B37]/40 hover:bg-[#F2E9DA] hover:text-[#132E20] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37]"
        >
          <Bell className="h-4 w-4 text-[#2E5B37]" aria-hidden="true" />
          <span>Avisos</span>
          {reportedQuestions.length > 0 && (
            <span className="rounded-full bg-[#B42318] px-1.5 py-0.5 text-[10px] font-extrabold text-white tabular-nums">
              {reportedQuestions.length}
            </span>
          )}
        </button>

        {isNotificationsOpen && (
          <div
            className={`absolute top-full z-50 mt-2 w-80 max-w-[calc(100vw-3rem)] overflow-hidden rounded-2xl border border-[#3E2B20]/15 bg-[#FFFCF7] text-[#2C1E16] shadow-2xl ${
              insideHero ? 'left-0' : 'right-0'
            }`}
          >
            <div className="border-b border-[#3E2B20]/10 bg-[#F2E9DA]/65 px-4 py-3">
              <p className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#7D6352]">
                Notificações
              </p>
              <p className="mt-0.5 text-xs font-bold text-[#2C1E16]">
                {reportedQuestions.length > 0
                  ? `${reportedQuestions.length} questão(ões) precisam de revisão`
                  : 'Tudo em ordem por aqui'}
              </p>
            </div>
            {reportedQuestions.length > 0 ? (
              <div className="max-h-72 space-y-1 overflow-y-auto p-2">
                {reportedQuestions.map((notification) => (
                  <button
                    key={`${notification.monitorId}-${notification.questionId}`}
                    type="button"
                    onClick={() => {
                      setIsNotificationsOpen(false);
                      router.push(
                        `/professor/monitores/${notification.monitorId}?questionId=${encodeURIComponent(
                          notification.questionId,
                        )}`,
                      );
                    }}
                    className="flex w-full items-start gap-2.5 rounded-xl p-2.5 text-left transition-colors hover:bg-[#FEE4E2]/50"
                  >
                    <MessageSquareWarning className="mt-0.5 h-4 w-4 shrink-0 text-[#B42318]" />
                    <span className="min-w-0">
                      <span className="block text-xs font-bold text-[#B42318]">
                        Uma questão foi reportada
                      </span>
                      <span className="mt-0.5 block text-[11px] text-[#5A4233]">
                        No monitor {notification.monitorName}. Clique para revisar.
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="px-4 py-4 text-xs text-[#7D6352]">Nenhuma questão reportada.</p>
            )}
          </div>
        )}
      </div>

      <Button
        variant="secondary"
        size="md"
        onClick={openMonitorCreation}
        className="flex-1 border-2 border-[#2E5B37] bg-[#F5EFE4] font-extrabold text-[#132E20] shadow-[0_8px_20px_-8px_rgba(19,46,32,0.34)] hover:bg-[#FFFDF8] hover:text-[#0B1E14] focus-visible:outline-[#2E5B37] sm:flex-none"
      >
        <span className="grid h-5 w-5 place-items-center rounded-md bg-[#2E5B37]/15 text-[#132E20]">
          <Plus className="h-3.5 w-3.5 stroke-[2.5]" aria-hidden="true" />
        </span>
        Novo Monitor
      </Button>
    </div>
  );

  if (loadingMonitors && activeTab === 'overview') {
    return (
      <>
        <TeacherDashboardOverviewSkeleton />
        <TeacherMonitorCreationModal
          isOpen={isMonitorCreationOpen}
          onClose={() => setIsMonitorCreationOpen(false)}
          onCreated={handleMonitorCreated}
        />
      </>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Greeting & Utility Row (only when Liquid Glass Hero is not active AND not loading) */}
      {!showLiquidHero && !loadingMonitors && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h1 className="truncate font-heading text-2xl font-extrabold text-[#2C1E16] sm:text-[28px]">
              Olá, {displayName}
            </h1>
          </div>

          {renderUtilityActions(false)}
        </div>
      )}

      {/* Hero Command Card + Asaas Extension */}
      <div className="w-full">
        {loadingMonitors ? (
          <div
            data-testid="teacher-hero-skeleton"
            className="relative w-full overflow-hidden rounded-[28px] border border-white/65 bg-gradient-to-br from-[#FFFDF8]/50 via-[#F2ECE0]/35 to-[#112E1F]/40 p-5 shadow-[inset_0_2px_0_rgba(255,255,255,0.78),0_26px_54px_-18px_rgba(10,28,18,0.36)] backdrop-blur-2xl sm:p-6"
          >
            <div className="grid grid-cols-1 items-stretch gap-5 lg:grid-cols-12 lg:gap-6">
              <div className="flex min-w-0 flex-col justify-between gap-4 lg:col-span-6 xl:col-span-7">
                <div className="flex items-center gap-4">
                  <div className="h-20 w-20 shrink-0 animate-pulse rounded-full bg-[#132E20]/15" />
                  <div className="flex-1 space-y-2.5">
                    <div className="h-4 w-40 animate-pulse rounded-full bg-[#1B4332]/15" />
                    <div className="h-7 w-52 animate-pulse rounded-xl bg-[#132E20]/15" />
                    <div className="h-3.5 w-64 animate-pulse rounded-lg bg-[#3E2B20]/12" />
                  </div>
                </div>
                <div className="h-14 w-full animate-pulse rounded-[18px] bg-[#FFFAF0]/60" />
              </div>
              <div className="h-48 animate-pulse rounded-[22px] bg-[#0D2418]/85 lg:col-span-6 xl:col-span-5" />
            </div>
          </div>
        ) : monitorLoadError ? (
          <div className="w-full rounded-[20px] border border-[#B54708]/25 bg-[#FEF3C7]/95 p-5 text-sm font-semibold text-[#7A2E0E] backdrop-blur-md">
            {monitorLoadError} Você ainda pode configurar sua conta de recebimento.
          </div>
        ) : !hasPublishedAgent ? (
          <TeacherOnboardingBanner
            teacher={teacher}
            hasProfile={hasProfile}
            hasProducts={monitors.length > 0}
            paymentAccountApproved={isPaymentAccountEligible}
            paymentAccountStatus={paymentAccountStatus}
            paymentAccountRejectionReason={paymentAccount?.rejectionReason ?? null}
            onStartOnboarding={onOpenOnboarding}
            hasBottomExtension={showPaymentExtension}
          />
        ) : (
          <div
            data-testid="teacher-liquid-glass-hero"
            className="relative w-full overflow-visible rounded-[28px] border border-white/65 bg-gradient-to-br from-[#FFFDF8]/50 via-[#F2ECE0]/35 to-[#112E1F]/40 p-5 shadow-[inset_0_2px_0_rgba(255,255,255,0.78),0_26px_54px_-18px_rgba(10,28,18,0.36)] backdrop-blur-2xl sm:p-6"
          >
            {/* Subtle liquid refraction glows */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-hidden rounded-[28px]"
            >
              <div className="absolute -left-16 -top-16 h-64 w-64 rounded-full bg-[#76D69B]/20 blur-3xl" />
              <div className="absolute -bottom-20 right-1/3 h-64 w-64 rounded-full bg-[#F5F1E8]/25 blur-3xl" />
            </div>

            <div className="relative z-10 grid grid-cols-1 items-stretch gap-5 lg:grid-cols-12 lg:gap-6">
              {/* Left: Welcome + Profile Photo + Actions + Compact Pending Card */}
              <div className="flex min-w-0 flex-col justify-between gap-4 px-1 py-1.5 lg:col-span-6 xl:col-span-7">
                <div className="space-y-4">
                  <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-5">
                    <div className="relative h-20 w-20 shrink-0 rounded-full bg-gradient-to-br from-white/95 to-[#76D69B]/65 p-1 shadow-[0_12px_26px_rgba(19,46,32,0.22)]">
                      <div className="h-full w-full overflow-hidden rounded-full bg-[#132E20]">
                        {teacher?.avatarUrl ? (
                          <OptimizedImage
                            src={teacher.avatarUrl}
                            alt={`Foto de perfil de ${displayName}`}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="grid h-full w-full place-items-center bg-gradient-to-br from-[#132E20] to-[#2E5B37] font-heading text-2xl font-extrabold text-[#F5F1E8]">
                            {displayName.charAt(0).toUpperCase()}
                          </div>
                        )}
                      </div>
                      <span
                        aria-hidden="true"
                        className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full border-[2.5px] border-[#F5F1E8] bg-[#2E5B37]"
                      />
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-[#1B4332]">
                          Bem-vindo(a) de volta
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2E5B37]/30 bg-[#2E5B37]/15 px-2.5 py-0.5 text-[10.5px] font-extrabold uppercase tracking-[0.06em] text-[#132E20]">
                          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#2E5B37]" />
                          PÁGINA ATIVA
                        </span>
                      </div>
                      <h1 className="mt-1 font-heading text-2xl font-extrabold leading-tight tracking-tight text-[#132E20] sm:text-[28px]">
                        {displayName}
                      </h1>
                      <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#2E241D]/90 sm:text-sm">
                        Gerencie seus monitores, acompanhe os alunos e compartilhe sua vitrine pública pelo painel ao lado.
                      </p>
                    </div>
                  </div>

                  {renderUtilityActions(true)}
                </div>

                {showPaymentExtension && (
                  <div id="teacher-payment-account">
                    <TeacherPaymentAccountPanel
                      teacher={teacher}
                      variant="compact"
                      onAccountChange={setPaymentAccount}
                      onAccountLoaded={() => setPaymentAccountLoaded(true)}
                      isFormOpen={isPaymentAccountFormOpen}
                      onFormOpenChange={setIsPaymentAccountFormOpen}
                      onSessionExpired={() =>
                        router.replace('/?login=true&perfil=professor&session=expired')
                      }
                    />
                  </div>
                )}
              </div>

              {/* Right: Consolidated Info Dock (Public Page + Commission) */}
              <div className="flex min-w-0 flex-col justify-between gap-4 rounded-[22px] border border-white/25 bg-gradient-to-br from-[#0D2418]/85 to-[#091911]/92 p-5 text-[#F5F1E8] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.22),0_18px_36px_rgba(8,22,14,0.32)] backdrop-blur-xl lg:col-span-6 xl:col-span-5">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="inline-flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-[0.11em] text-[#76D69B]">
                      <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                      Sua Página Pública
                    </h2>
                    <Link
                      href={publicUrl}
                      target="_blank"
                      className="inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#F5F1E8] px-3.5 text-xs font-extrabold text-[#132E20] shadow-xs transition-colors hover:bg-white"
                    >
                      <span className="whitespace-nowrap">Acessar Minha Página</span>
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                  </div>

                  <p className="text-xs leading-relaxed text-[#F5F1E8]/75">
                    A vitrine onde alunos encontram seus assistentes de estudo e assinam seus planos.
                  </p>

                  <div className="flex min-w-0 items-center justify-between gap-2 rounded-2xl border border-white/15 bg-white/10 p-1 pl-3.5">
                    <span className="truncate font-mono text-xs text-[#F5F1E8] select-all">
                      {publicUrl.replace('http://', '').replace('https://', '')}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyLink}
                      title="Copiar Link da Página"
                      className={`inline-flex min-h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-bold transition-colors ${
                        copied
                          ? 'bg-[#2E5B37] text-white'
                          : 'border border-white/20 bg-white/15 text-white hover:bg-white/25'
                      }`}
                    >
                      {copied ? (
                        <>
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copiado!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copiar</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="space-y-2.5 border-t border-white/15 pt-4">
                  <span className="inline-flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-[0.11em] text-[#F5F1E8]/70">
                    <TrendingUp className="h-3.5 w-3.5 text-[#76D69B]" aria-hidden="true" />
                    Parceria na venda direta
                  </span>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="rounded-xl border border-white/15 bg-white/[0.07] px-3 py-2.5">
                      <span className="block text-[10px] font-extrabold uppercase tracking-wider text-[#F5F1E8]/75">
                        Videoaulas
                      </span>
                      <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                        <span className="font-heading text-2xl font-extrabold leading-none text-[#76D69B]">
                          70%
                        </span>
                        <span className="text-[11px] font-bold text-[#F5F1E8]">professor</span>
                      </div>
                      <span className="mt-1 block text-[11px] font-medium tabular-nums text-[#F5F1E8]/70">
                        30% plataforma
                      </span>
                    </div>

                    <div className="rounded-xl border border-white/15 bg-white/[0.07] px-3 py-2.5">
                      <span className="block text-[10px] font-extrabold uppercase tracking-wider text-[#F5F1E8]/75">
                        Monitor
                      </span>
                      <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                        <span className="font-heading text-2xl font-extrabold leading-none text-[#76D69B]">
                          50%
                        </span>
                        <span className="text-[11px] font-bold text-[#F5F1E8]">professor</span>
                      </div>
                      <span className="mt-1 block text-[11px] font-medium tabular-nums text-[#F5F1E8]/70">
                        50% plataforma
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {!loadingMonitors && showPaymentExtension && !showLiquidHero && (
          <div id="teacher-payment-account">
            <TeacherPaymentAccountPanel
              teacher={teacher}
              variant="extension"
              onAccountChange={setPaymentAccount}
              onAccountLoaded={() => setPaymentAccountLoaded(true)}
              isFormOpen={isPaymentAccountFormOpen}
              onFormOpenChange={setIsPaymentAccountFormOpen}
              onSessionExpired={() =>
                router.replace('/?login=true&perfil=professor&session=expired')
              }
            />
          </div>
        )}
      </div>

      {isProfileActive && paymentAccountLoaded && isPaymentAccountEligible && (
        <Card
          variant="glass"
          padding="sm"
          className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div>
            <h2 className="text-sm font-extrabold text-[#132E20]">Conta de recebimento Asaas</h2>
            <p className="mt-0.5 text-xs text-[#5A4233]">
              Sua conta está aprovada para receber os repasses.
            </p>
          </div>
          <Link
            href={paymentAccount?.onboardingUrl || '/professor/conta'}
            target={paymentAccount?.onboardingUrl ? '_blank' : undefined}
            rel={paymentAccount?.onboardingUrl ? 'noreferrer' : undefined}
            className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-[#2E5B37] px-4 text-xs font-bold text-white transition-colors hover:bg-[#1B4332]"
          >
            Acessar conta de recebimento Asaas
            <ExternalLink className="h-4 w-4" />
          </Link>
        </Card>
      )}

      {/* Optional Inline Tabs when rendered standalone without TeacherSidebar */}
      {!hideInlineTabs && (
        <div className="glass-surface-warm flex items-center gap-1.5 overflow-x-auto rounded-2xl p-1.5">
          <button
            type="button"
            onClick={() => setActiveTab('overview')}
            className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 text-xs font-bold transition-all ${
              activeTab === 'overview'
                ? 'bg-[#132E20] text-white shadow-sm'
                : 'text-[#5A4233] hover:bg-[#E5D9C4]/60'
            }`}
          >
            <House className="h-3.5 w-3.5" />
            Visão Geral
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('students')}
            className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 text-xs font-bold transition-all ${
              activeTab === 'students'
                ? 'bg-[#132E20] text-white shadow-sm'
                : 'text-[#5A4233] hover:bg-[#E5D9C4]/60'
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            Alunos &amp; Assinaturas
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('intelligence')}
            className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 text-xs font-bold transition-all ${
              activeTab === 'intelligence'
                ? 'bg-[#132E20] text-white shadow-sm'
                : 'text-[#5A4233] hover:bg-[#E5D9C4]/60'
            }`}
          >
            <BrainCircuit className="h-3.5 w-3.5" aria-hidden="true" />
            Painel de Inteligência
          </button>
          <Link
            href="/professor/turmas"
            className="inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-xl px-4 text-xs font-bold text-[#5A4233] transition-all hover:bg-[#E5D9C4]/60"
          >
            <GraduationCap className="h-3.5 w-3.5" />
            Turmas patrocinadas
          </Link>
          <button
            type="button"
            onClick={() => setActiveTab('ranking')}
            className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 text-xs font-bold transition-all ${
              activeTab === 'ranking'
                ? 'bg-[#132E20] text-white shadow-sm'
                : 'text-[#5A4233] hover:bg-[#E5D9C4]/60'
            }`}
          >
            <Trophy className="h-3.5 w-3.5 text-[#B54708]" />
            <span>Meu Ranking</span>
          </button>
        </div>
      )}

      {activeTab === 'intelligence' ? (
        <TeacherIntelligencePanel />
      ) : activeTab === 'students' ? (
        <section className="space-y-5">
          <div className="glass-surface-warm flex flex-col gap-2 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-heading text-lg font-bold text-[#2C1E16]">
                Alunos &amp; Assinaturas
              </h2>
              <p className="text-xs text-[#5A4233]">
                Alunos vinculados aos seus monitores e situação das assinaturas.
              </p>
            </div>
            <Badge variant="success" dot className="self-start tabular-nums sm:self-auto">
              {activeStudentCount} aluno{activeStudentCount === 1 ? '' : 's'} ativo
              {activeStudentCount === 1 ? '' : 's'}
            </Badge>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Card variant="kpi" padding="md">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-extrabold uppercase tracking-[0.08em] text-[#7D6352]">
                  Repasse Mensal Ativo
                </span>
                <div className="grid h-9 w-9 place-items-center rounded-xl bg-[#2E5B37]/14 text-[#1B4332]">
                  <DollarSign className="h-4 w-4" />
                </div>
              </div>
              <h3 className="font-heading text-2xl font-extrabold tabular-nums text-[#163C22]">
                {loadingStudents ? (
                  <span className="inline-block h-7 w-24 animate-pulse rounded-lg bg-[#163C22]/15 align-middle" />
                ) : (
                  formatCurrency(activeMonthlyPayoutCents)
                )}
              </h3>
              <p className="text-xs text-[#7D6352]">
                {loadingStudents ? (
                  <span className="inline-block h-3.5 w-40 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
                ) : (
                  'Previsão de repasse das assinaturas ativas'
                )}
              </p>
            </Card>

            <Card variant="kpi" padding="md">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-extrabold uppercase tracking-[0.08em] text-[#7D6352]">
                  Número de Alunos
                </span>
                <div className="grid h-9 w-9 place-items-center rounded-xl bg-[#3E2B20]/12 text-[#3E2B20]">
                  <Users className="h-4 w-4" />
                </div>
              </div>
              <h3 className="font-heading text-2xl font-extrabold tabular-nums text-[#2C1E16]">
                {loadingStudents ? (
                  <span className="inline-block h-7 w-12 animate-pulse rounded-lg bg-[#2C1E16]/14 align-middle" />
                ) : (
                  activeStudentCount
                )}
              </h3>
              <p className="text-xs text-[#7D6352]">
                {loadingStudents ? (
                  <span className="inline-block h-3.5 w-28 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
                ) : (
                  `${activeSubscriptionsCount} assinatura${activeSubscriptionsCount === 1 ? '' : 's'} ativa${activeSubscriptionsCount === 1 ? '' : 's'}`
                )}
              </p>
            </Card>

            <Card variant="kpi" padding="md">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-extrabold uppercase tracking-[0.08em] text-[#7D6352]">
                  Cancelamentos do Mês
                </span>
                <div className="grid h-9 w-9 place-items-center rounded-xl bg-[#B54708]/14 text-[#B54708]">
                  <UserMinus className="h-4 w-4" />
                </div>
              </div>
              <h3 className="font-heading text-2xl font-extrabold tabular-nums text-[#2C1E16]">
                {loadingStudents ? (
                  <span className="inline-block h-7 w-12 animate-pulse rounded-lg bg-[#2C1E16]/14 align-middle" />
                ) : (
                  monthlyCancellationsCount
                )}
              </h3>
              <p className="text-xs text-[#7D6352]">
                {loadingStudents ? (
                  <span className="inline-block h-3.5 w-36 animate-pulse rounded bg-[#3E2B20]/10 align-middle" />
                ) : monthlyCancellationsCount === 0 ? (
                  'Nenhum cancelamento neste mês'
                ) : (
                  `${monthlyCancellationsCount} cancelamento${monthlyCancellationsCount === 1 ? '' : 's'} neste mês`
                )}
              </p>
            </Card>
          </div>

          {loadingStudents ? (
            <Card variant="glass" padding="none" className="overflow-hidden" aria-busy="true">
              <div className="space-y-3 p-5">
                {Array.from({ length: 3 }, (_, index) => (
                  <div key={index} className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="h-9 w-9 animate-pulse rounded-full bg-[#2E5B37]/14" />
                      <div className="space-y-1.5">
                        <div className="h-3.5 w-36 animate-pulse rounded bg-[#2C1E16]/14" />
                        <div className="h-3 w-44 animate-pulse rounded bg-[#3E2B20]/10" />
                      </div>
                    </div>
                    <div className="h-6 w-20 animate-pulse rounded-full bg-[#2E5B37]/14" />
                  </div>
                ))}
              </div>
            </Card>
          ) : studentLoadError ? (
            <div className="rounded-[20px] border border-[#B42318]/25 bg-[#FEE4E2] p-5 text-sm font-semibold text-[#B42318]">
              {studentLoadError}
            </div>
          ) : studentSubscriptions.length === 0 ? (
            <Card variant="glass" padding="lg" className="py-10 text-center">
              <Users className="mx-auto h-10 w-10 text-[#7D6352]/50" />
              <h3 className="mt-3 font-heading text-base font-bold text-[#2C1E16]">
                Nenhum aluno com assinatura ativa
              </h3>
              <p className="mt-1 text-xs text-[#5A4233]">
                Quando um aluno contratar um monitor seu, ele aparecerá nesta lista.
              </p>
            </Card>
          ) : (
            <Card variant="glass" padding="none" className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[740px] text-left text-xs sm:text-sm">
                  <thead className="border-b border-[#3E2B20]/12 bg-[#F2E9DA]/60 text-[10px] font-extrabold uppercase tracking-wider text-[#7D6352]">
                    <tr>
                      <th className="px-5 py-3.5">Aluno</th>
                      <th className="px-4 py-3.5">Monitor</th>
                      <th className="px-4 py-3.5">Repasse estimado</th>
                      <th className="px-4 py-3.5">Recebido</th>
                      <th className="px-4 py-3.5">Próxima cobrança</th>
                      <th className="px-5 py-3.5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#3E2B20]/10">
                    {studentSubscriptions.map((subscription, index) => (
                      <tr
                        key={
                          subscription.id ||
                          `${subscription.subscriptionId || ''}-${subscription.studentId}-${subscription.monitorId}-${index}`
                        }
                        className="transition-colors hover:bg-white/60"
                      >
                        <td className="px-5 py-3.5">
                          <div className="flex items-center gap-3">
                            {subscription.avatarUrl ? (
                              <OptimizedImage
                                src={subscription.avatarUrl}
                                alt=""
                                className="h-9 w-9 shrink-0 rounded-full object-cover"
                              />
                            ) : (
                              <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#2E5B37]/15 font-bold text-[#1B4332]">
                                {subscription.fullName.slice(0, 1).toUpperCase()}
                              </div>
                            )}
                            <div className="min-w-0">
                              <p className="truncate font-bold text-[#2C1E16]">
                                {subscription.fullName}
                              </p>
                              <p className="truncate text-[11px] text-[#7D6352]">
                                {subscription.email}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3.5 font-semibold text-[#2C1E16]">
                          {subscription.kind === 'COMBO' ? (
                            <>
                              <Badge variant="success">Combo</Badge>{' '}
                              {subscription.courseTitle ? `${subscription.courseTitle} + ` : ''}
                              {subscription.monitorName}
                            </>
                          ) : (
                            subscription.monitorName
                          )}
                        </td>
                        <td className="px-4 py-3.5 font-bold tabular-nums text-[#1B4332]">
                          {formatCurrency(subscription.expectedTeacherCents ?? 0)}
                          <span className="font-normal text-[#7D6352]">
                            {subscription.billingInterval === 'ANNUAL' ? '/ano' : '/mês'}
                          </span>{' '}
                          <span className="font-normal text-[#7D6352]">
                            ({Number((subscription.teacherPercentageSnapshot ?? 0).toFixed(2))}%)
                          </span>
                          {subscription.billingInterval === 'ANNUAL' ? (
                            <span className="block text-[11px] font-normal text-[#7D6352]">
                              ≈ {formatCurrency(subscription.monthlyTeacherCents ?? Math.round((subscription.expectedTeacherCents ?? 0) / (subscription.serviceMonths || 12)))}/mês
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3.5 font-semibold tabular-nums text-[#3E2B20]">
                          {formatCurrency(subscription.settledTeacherCents ?? 0)}
                        </td>
                        <td className="px-4 py-3.5 tabular-nums text-[#5A4233]">
                          {formatDate(subscription.nextDueDate || subscription.currentPeriodEnd)}
                        </td>
                        <td className="px-5 py-3.5">
                          <Badge
                            variant={subscription.itemStatus === 'CANCEL_PENDING' ? 'warning' : 'success'}
                            dot
                          >
                            {subscription.itemStatus === 'CANCEL_PENDING'
                              ? 'Acesso até a data'
                              : 'Ativa'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </section>
      ) : activeTab === 'ranking' ? (
        <TeacherMonitorRankingView monitors={monitors} onCreateMonitor={openMonitorCreation} />
      ) : (
        <>
          {/* 4 Frosted Glass KPI Cards */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {metrics.map((metric, idx) => {
              const Icon = metric.icon;
              return (
                <Card key={idx} variant="kpi" padding="md">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-h-[28px] text-[11px] font-extrabold uppercase tracking-[0.07em] text-[#7D6352]">
                      {metric.title}
                    </span>
                    <div className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl ${metric.iconBg}`}>
                      <Icon className="h-4 w-4" />
                    </div>
                  </div>
                  <h3
                    className={`font-heading text-2xl font-extrabold tabular-nums ${
                      metric.valueClass || 'text-[#2C1E16]'
                    }`}
                  >
                    {metric.value}
                  </h3>
                  <p className="text-xs text-[#7D6352]">{metric.change}</p>
                </Card>
              );
            })}
          </div>

          {/* Main Grid: Monitors / Onboarding + Right Column */}
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
            <div className="min-w-0 xl:col-span-2">
              {hasProfile ? (
                loadingMonitors ? (
                  <div className="space-y-3.5" aria-busy="true">
                    <div className="glass-surface-warm flex items-center justify-between gap-3 rounded-2xl px-4 py-3">
                      <div className="space-y-1.5">
                        <div className="h-4 w-44 animate-pulse rounded bg-[#2C1E16]/14" />
                        <div className="h-3 w-56 animate-pulse rounded bg-[#3E2B20]/10" />
                      </div>
                      <div className="h-6 w-12 animate-pulse rounded-full bg-[#2E5B37]/14" />
                    </div>
                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                      {Array.from({ length: 2 }, (_, index) => (
                        <div
                          key={index}
                          className="glass-surface-warm flex min-h-[168px] flex-col justify-between gap-4 rounded-[20px] p-5"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="h-10 w-10 animate-pulse rounded-xl bg-[#2E5B37]/14" />
                            <div className="h-6 w-20 animate-pulse rounded-full bg-[#3E2B20]/10" />
                          </div>
                          <div className="space-y-2">
                            <div className="h-5 w-40 animate-pulse rounded bg-[#2C1E16]/14" />
                            <div className="h-3.5 w-28 animate-pulse rounded bg-[#3E2B20]/10" />
                          </div>
                          <div className="h-3.5 w-24 animate-pulse rounded bg-[#2E5B37]/14" />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3.5">
                    <div className="glass-surface-warm flex items-center justify-between gap-3 rounded-2xl px-4 py-3">
                      <div>
                        <h2 className="font-heading text-base font-extrabold text-[#2C1E16]">
                          Meus Monitores de IA
                        </h2>
                        <p className="text-xs text-[#5A4233]">
                          Seus assistentes publicados e em rascunho.
                        </p>
                      </div>
                      <Badge variant="success" className="tabular-nums">
                        {monitors.length} / 3
                      </Badge>
                    </div>

                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                      {monitors.map((monitor) => (
                        <button
                          key={monitor.id}
                          type="button"
                          onClick={() => router.push(`/professor/monitores/${monitor.id}`)}
                          className="glass-surface-warm group flex min-h-[168px] w-full flex-col justify-between gap-4 rounded-[20px] p-5 text-left transition-all hover:-translate-y-0.5 hover:bg-[#FFFCF7]/92"
                        >
                          <div className="flex w-full items-start justify-between gap-2">
                            <div
                              className={`relative grid h-10 w-10 shrink-0 place-items-center rounded-xl ${
                                monitor.hasReportedQuestions
                                  ? 'bg-[#FEE4E2] text-[#B42318]'
                                  : 'bg-[#2E5B37]/14 text-[#1B4332]'
                              }`}
                            >
                              <Bot className="h-5 w-5" aria-hidden="true" />
                              {monitor.hasReportedQuestions && (
                                <AlertTriangle
                                  className="absolute -right-1 -top-1 h-4 w-4 rounded-full bg-white text-[#B42318]"
                                  aria-label="Possui questão reportada"
                                />
                              )}
                            </div>
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {monitor.hasReportedQuestions && (
                                <Badge variant="danger" dot>
                                  Revisar
                                </Badge>
                              )}
                              {renderStatusBadge(monitor.status)}
                            </div>
                          </div>

                          <div className="min-w-0">
                            <h3 className="truncate font-heading text-lg font-bold text-[#2C1E16]">
                              {monitor.name}
                            </h3>
                            <p className="mt-1 text-xs text-[#5A4233]">
                              {monitor.subjects.length}{' '}
                              {monitor.subjects.length === 1
                                ? 'matéria estruturada'
                                : 'matérias estruturadas'}
                            </p>
                          </div>

                          <span
                            className={`inline-flex items-center gap-1 text-xs font-bold ${
                              monitor.hasReportedQuestions
                                ? 'text-[#B42318]'
                                : 'text-[#1B4332] group-hover:translate-x-0.5 transition-transform'
                            }`}
                          >
                            {monitor.hasReportedQuestions
                              ? 'Revisar questão'
                              : monitor.status === 'PUBLISHED'
                                ? 'Abrir workspace'
                                : 'Continuar edição'}
                            <ArrowRight className="h-3.5 w-3.5" />
                          </span>
                        </button>
                      ))}

                      <button
                        type="button"
                        onClick={openMonitorCreation}
                        disabled={!canCreateProducts}
                        title={
                          canCreateProducts
                            ? 'Criar novo Monitor de IA'
                            : 'Complete o perfil do professor para criar um rascunho'
                        }
                        className={`group flex min-h-[168px] w-full flex-col items-center justify-center gap-2.5 rounded-[20px] border-2 border-dashed border-white/70 bg-[#FFFCF7]/55 p-5 text-[#2C1E16] backdrop-blur-md transition-all ${
                          canCreateProducts
                            ? 'cursor-pointer hover:border-[#2E5B37] hover:bg-[#FFFCF7]/82'
                            : 'cursor-not-allowed opacity-60'
                        }`}
                      >
                        <span className="grid h-12 w-12 place-items-center rounded-2xl bg-[#132E20]/12 text-[#132E20] transition-colors group-hover:bg-[#132E20] group-hover:text-white">
                          <Plus className="h-6 w-6" aria-hidden="true" />
                        </span>
                        <span className="font-heading text-sm font-extrabold">
                          Criar Monitor de IA
                        </span>
                        <span className="text-[11px] text-[#5A4233]">
                          Configure matérias, bancas e questões
                        </span>
                      </button>
                    </div>
                  </div>
                )
              ) : (
                <div className="space-y-4">
                  <div className="glass-surface-warm flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-3.5">
                    <div>
                      <h2 className="font-heading text-lg font-bold text-[#2C1E16]">
                        Jornada de Ativação do Professor
                      </h2>
                      <p className="text-xs text-[#5A4233]">
                        Conclua os 4 passos para colocar seus produtos e assistentes no ar.
                      </p>
                    </div>
                    {!hasProfile && (
                      <button
                        type="button"
                        onClick={onOpenOnboarding}
                        className="inline-flex min-h-9 items-center gap-1 rounded-xl bg-[#132E20] px-3 text-xs font-bold text-white"
                      >
                        <span>Completar Cadastro</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3.5">
                    {setupModules.map((item, idx) => (
                      <Card
                        key={idx}
                        variant="glass"
                        padding="md"
                        className={`flex flex-col justify-between gap-4 sm:flex-row sm:items-center ${
                          item.isLocked ? 'opacity-75' : ''
                        }`}
                      >
                        <div className="flex items-start gap-3.5">
                          <div
                            className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl text-xs font-extrabold ${
                              item.isCompleted
                                ? 'bg-[#E8F3EC] text-[#2E5B37]'
                                : item.inReview
                                  ? 'bg-[#FEF3C7] text-[#B54708]'
                                  : item.isLocked
                                    ? 'bg-[#3E2B20]/10 text-[#7D6352]'
                                    : 'bg-[#132E20]/12 text-[#132E20]'
                            }`}
                          >
                            {item.step}
                          </div>
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-bold text-[#2C1E16]">{item.title}</h3>
                              <Badge
                                variant={
                                  item.isCompleted
                                    ? 'success'
                                    : item.inReview
                                      ? 'warning'
                                      : item.isLocked
                                        ? 'neutral'
                                        : 'warning'
                                }
                              >
                                {item.status}
                              </Badge>
                            </div>
                            <p className="max-w-lg text-xs leading-relaxed text-[#5A4233]">
                              {item.description}
                            </p>
                          </div>
                        </div>

                        <div className="shrink-0">
                          {item.disabled ? (
                            <span className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[#3E2B20]/15 bg-[#F8F5EE] px-3.5 text-xs font-bold text-[#5A4233]">
                              {item.inReview ? (
                                <Clock className="h-3.5 w-3.5 text-[#B54708]" />
                              ) : (
                                <CheckCircle2 className="h-3.5 w-3.5 text-[#2E5B37]" />
                              )}
                              <span>{item.actionText}</span>
                            </span>
                          ) : item.isLocked ? (
                            <Button variant="secondary" size="sm" disabled>
                              <Lock className="h-3.5 w-3.5" />
                              <span>{item.actionText}</span>
                            </Button>
                          ) : (
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={item.onClick}
                              className="min-h-10 px-4"
                            >
                              <span>{item.actionText}</span>
                              <ArrowRight className="h-3.5 w-3.5 text-[#76D69B]" />
                            </Button>
                          )}
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Right Sidebar Column */}
            <div className="space-y-4">
              {/* Quick Shortcuts Card */}
              <Card variant="dark" padding="md" className="space-y-3">
                <p className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-[#76D69B]">
                  Atalhos do painel
                </p>
                <div className="space-y-2">
                  <Link
                    href="/professor/turmas"
                    className="flex min-h-11 items-center justify-between gap-2 rounded-xl border border-[#76D69B]/20 bg-white/[0.06] px-3.5 text-xs font-bold text-[#F5F1E8] transition-colors hover:border-[#76D69B]/45 hover:bg-[#76D69B]/15"
                  >
                    <span className="inline-flex items-center gap-2">
                      <GraduationCap className="h-4 w-4 text-[#76D69B]" />
                      Turmas patrocinadas
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-[#76D69B]" />
                  </Link>

                  <button
                    type="button"
                    onClick={openPaymentAccountFlow}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-[#76D69B]/20 bg-white/[0.06] px-3.5 text-left text-xs font-bold text-[#F5F1E8] transition-colors hover:border-[#76D69B]/45 hover:bg-[#76D69B]/15"
                  >
                    <span className="inline-flex items-center gap-2">
                      <CreditCard className="h-4 w-4 text-amber-400" />
                      Conta de recebimento
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-[#76D69B]" />
                  </button>

                  <Link
                    href="/professor/perfil"
                    className="flex min-h-11 items-center justify-between gap-2 rounded-xl border border-[#76D69B]/20 bg-white/[0.06] px-3.5 text-xs font-bold text-[#F5F1E8] transition-colors hover:border-[#76D69B]/45 hover:bg-[#76D69B]/15"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Pencil className="h-4 w-4 text-[#76D69B]" />
                      Editar perfil e vitrine
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-[#76D69B]" />
                  </Link>
                </div>
              </Card>

              {!loadingMonitors && !hasPublishedAgent && hasProfile && (
                <Card variant="glass" padding="md" className="space-y-3">
                  <div className="grid h-10 w-10 place-items-center rounded-xl bg-[#FEF3C7] text-[#B54708]">
                    <Lock className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-heading text-base font-bold text-[#2C1E16]">
                      Página Pública Pendente
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-[#5A4233]">
                      {isProfileActive
                        ? 'Sua página de vendas será ativada automaticamente assim que você publicar seu 1º Agente IA de estudo.'
                        : 'Você pode criar rascunhos agora. A publicação ficará disponível após a aprovação do perfil e da conta de recebimento.'}
                    </p>
                  </div>
                </Card>
              )}

              <Card variant="glass" padding="md" className="space-y-3">
                <div className="flex items-center gap-2.5 text-[#2C1E16]">
                  <span className="grid h-8 w-8 place-items-center rounded-xl bg-[#2E5B37]/14 text-[#1B4332]">
                    <HelpCircle className="h-4 w-4" />
                  </span>
                  <h3 className="font-heading text-sm font-bold">Precisa de Ajuda no Setup?</h3>
                </div>
                <p className="text-xs leading-relaxed text-[#5A4233]">
                  Consulte nosso suporte pedagógico ou o checklist completo para publicação dos
                  assistentes.
                </p>
                <a
                  href="https://wa.me/5522997892095?text=Ol%C3%A1%2C%20preciso%20de%20ajuda%20com%20o%20setup%20do%20meu%20painel%20no%20MeuMonitor%20AI"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-[#3E2B20]/20 bg-white/80 px-4 text-xs font-bold text-[#2C1E16] transition-colors hover:bg-white"
                >
                  Falar com suporte →
                </a>
              </Card>
            </div>
          </div>
        </>
      )}

      <TeacherMonitorCreationModal
        isOpen={isMonitorCreationOpen}
        onClose={() => setIsMonitorCreationOpen(false)}
        onCreated={handleMonitorCreated}
      />
    </div>
  );
};
