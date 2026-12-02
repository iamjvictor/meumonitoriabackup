'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Bell,
  BrainCircuit,
  GraduationCap,
  HelpCircle,
  House,
  LogOut,
  Menu,
  MessageSquareWarning,
  MonitorPlay,
  Trophy,
  User,
  Users,
  WalletCards,
  X,
} from 'lucide-react';
import { OptimizedImage } from '@/shared';
import type { TeacherProfile, UserInfo } from '../services/TeacherProfileService';
import type { ReportedQuestionNotification } from './TeacherHeader';

export type TeacherPanelSection =
  | 'overview'
  | 'students'
  | 'intelligence'
  | 'turmas'
  | 'cursos'
  | 'ranking'
  | 'account'
  | 'profile';

interface TeacherSidebarProps {
  teacher: TeacherProfile | null;
  user?: UserInfo | null;
  hasProfile: boolean;
  activeSection: TeacherPanelSection;
  onSelectTab?: (tab: 'overview' | 'students' | 'intelligence' | 'ranking') => void;
  onOpenOnboarding?: () => void;
  reportedQuestions?: ReportedQuestionNotification[];
  activeStudentCount?: number;
  hasPaymentPending?: boolean;
}

const SUPPORT_WHATSAPP_URL =
  'https://wa.me/5522997892095?text=Ol%C3%A1%2C%20preciso%20de%20ajuda%20com%20o%20meu%20painel%20no%20MeuMonitor%20AI';

export const TeacherSidebar: React.FC<TeacherSidebarProps> = ({
  teacher,
  user,
  hasProfile,
  activeSection,
  onSelectTab,
  onOpenOnboarding,
  reportedQuestions = [],
  activeStudentCount,
  hasPaymentPending = false,
}) => {
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);

  const displayName = teacher?.fullName || user?.fullName || 'Professor';
  const displayUsername = teacher?.username
    ? `@${teacher.username}`
    : teacher?.pageSlug
      ? `@${teacher.pageSlug}`
      : teacher?.email || user?.email || '';

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen]);

  const handleLogout = () => {
    if (typeof window !== 'undefined') {
      localStorage.removeItem('mm_teacher_profile');
      localStorage.removeItem('mm_user_info');
      localStorage.removeItem('mm_access_token');
      document.cookie = 'mm_access_token=; path=/; expires=Thu, 01 Jan 1970 00:00:01 GMT;';
      router.push('/?login=true');
    }
  };

  const handleDashboardTab = (tab: 'overview' | 'students' | 'intelligence' | 'ranking') => {
    setMobileOpen(false);
    if (onSelectTab) {
      onSelectTab(tab);
      return;
    }
    router.push(tab === 'overview' ? '/professor' : `/professor?tab=${tab}`);
  };

  const navItemClass = (isActive: boolean) =>
    `flex min-h-11 w-full items-center gap-2.5 rounded-xl border px-3 text-left text-xs font-semibold transition-all sm:text-[13px] ${
      isActive
        ? 'border-[#2E5B37]/25 bg-[#FFFCF6]/90 font-extrabold text-[#2C1E16] shadow-[0_2px_8px_rgba(44,30,22,0.06)]'
        : 'border-transparent text-[#5A4233] hover:bg-[#E5D9C4] hover:text-[#2C1E16]'
    }`;

  const renderSidebarBody = () => (
    <div className="flex h-full flex-col justify-between gap-6">
      <div className="space-y-4">
        {/* Brand Lockup */}
        <div className="flex items-center justify-between gap-2 border-b border-[#3E2B20]/15 px-1.5 pb-4">
          <Link
            href="/professor"
            onClick={() => setMobileOpen(false)}
            className="flex min-w-0 items-center gap-2.5"
          >
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-[#132E20] to-[#2E5B37] p-1.5 shadow-sm">
              <Image
                src="/logoSemfundo.png"
                alt="MeuMonitor AI"
                width={26}
                height={26}
                className="h-full w-full object-contain"
              />
            </div>
            <div className="min-w-0">
              <span className="flex items-center gap-1 font-heading text-base font-extrabold leading-tight tracking-tight text-[#2C1E16]">
                <span>MeuMonitor</span>
                <span className="text-[#2E5B37]">AI</span>
              </span>
              <span className="block text-[9px] font-extrabold uppercase tracking-[0.14em] text-[#7D6352]">
                Painel do Professor
              </span>
            </div>
          </Link>

          <button
            type="button"
            aria-label="Fechar menu"
            onClick={() => setMobileOpen(false)}
            className="grid h-9 w-9 place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#FFFCF6]/70 text-[#3E2B20] lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Principal */}
        <div>
          <p className="px-2.5 pb-1.5 text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#7D6352]">
            Principal
          </p>
          <nav className="space-y-1" aria-label="Navegação principal do professor">
            <button
              type="button"
              onClick={() => handleDashboardTab('overview')}
              className={navItemClass(activeSection === 'overview')}
            >
              <House className={`h-4 w-4 shrink-0 ${activeSection === 'overview' ? 'text-[#2E5B37]' : ''}`} />
              <span className="truncate">Visão Geral</span>
            </button>

            <Link
              href="/professor/cursos"
              onClick={() => setMobileOpen(false)}
              aria-current={activeSection === 'cursos' ? 'page' : undefined}
              className={navItemClass(activeSection === 'cursos')}
            >
              <MonitorPlay
                className={`h-4 w-4 shrink-0 ${activeSection === 'cursos' ? 'text-[#2E5B37]' : ''}`}
                aria-hidden="true"
              />
              <span className="truncate">Cursos</span>
              <span className="ml-auto rounded-full bg-[#2E5B37] px-2 py-0.5 text-[9.5px] font-extrabold uppercase text-[#F5F1E8]">
                Novo
              </span>
            </Link>

            <button
              type="button"
              onClick={() => handleDashboardTab('students')}
              className={navItemClass(activeSection === 'students')}
            >
              <Users className={`h-4 w-4 shrink-0 ${activeSection === 'students' ? 'text-[#2E5B37]' : ''}`} />
              <span className="truncate">Alunos &amp; Assinaturas</span>
              {typeof activeStudentCount === 'number' && activeStudentCount > 0 && (
                <span className="ml-auto rounded-full bg-[#2E5B37]/15 px-2 py-0.5 text-[10px] font-extrabold tabular-nums text-[#2E5B37]">
                  {activeStudentCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => handleDashboardTab('intelligence')}
              className={navItemClass(activeSection === 'intelligence')}
            >
              <BrainCircuit
                className={`h-4 w-4 shrink-0 ${activeSection === 'intelligence' ? 'text-[#2E5B37]' : ''}`}
              />
              <span className="truncate">Painel de Inteligência</span>
            </button>

            <Link
              href="/professor/turmas"
              onClick={() => setMobileOpen(false)}
              className={navItemClass(activeSection === 'turmas')}
            >
              <GraduationCap
                className={`h-4 w-4 shrink-0 ${activeSection === 'turmas' ? 'text-[#2E5B37]' : ''}`}
              />
              <span className="truncate">Turmas patrocinadas</span>
            </Link>

            <button
              type="button"
              onClick={() => handleDashboardTab('ranking')}
              className={navItemClass(activeSection === 'ranking')}
            >
              <Trophy
                className={`h-4 w-4 shrink-0 ${
                  activeSection === 'ranking' ? 'text-[#B54708]' : 'text-[#8C5A2B]'
                }`}
              />
              <span className="truncate">Meu Ranking</span>
            </button>
          </nav>
        </div>

        {/* Conta */}
        <div>
          <p className="px-2.5 pb-1.5 text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#7D6352]">
            Conta
          </p>
          <nav className="space-y-1" aria-label="Configurações da conta">
            {hasProfile ? (
              <>
                <Link
                  href="/professor/conta"
                  onClick={() => setMobileOpen(false)}
                  className={navItemClass(activeSection === 'account')}
                >
                  <WalletCards
                    className={`h-4 w-4 shrink-0 ${activeSection === 'account' ? 'text-[#2E5B37]' : ''}`}
                  />
                  <span className="truncate">Recebimento</span>
                  {hasPaymentPending && (
                    <span className="ml-auto rounded-full bg-[#B54708]/15 px-2 py-0.5 text-[10px] font-extrabold text-[#9A3412]">
                      !
                    </span>
                  )}
                </Link>
                <Link
                  href="/professor/perfil"
                  onClick={() => setMobileOpen(false)}
                  className={navItemClass(activeSection === 'profile')}
                >
                  <User
                    className={`h-4 w-4 shrink-0 ${activeSection === 'profile' ? 'text-[#2E5B37]' : ''}`}
                  />
                  <span className="truncate">Editar Perfil</span>
                </Link>
              </>
            ) : (
              onOpenOnboarding && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileOpen(false);
                    onOpenOnboarding();
                  }}
                  className="flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-[#B54708]/25 bg-[#FEF3C7]/70 px-3 text-left text-xs font-bold text-[#9A3412] transition-colors hover:bg-[#FEF3C7]"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span className="truncate">Completar Cadastro</span>
                </button>
              )
            )}

            <a
              href={SUPPORT_WHATSAPP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={navItemClass(false)}
            >
              <HelpCircle className="h-4 w-4 shrink-0" />
              <span className="truncate">Ajuda &amp; Suporte</span>
            </a>

            <button
              type="button"
              onClick={handleLogout}
              className="flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-transparent px-3 text-left text-xs font-semibold text-[#912018] transition-colors hover:bg-[#FEE4E2]/70 sm:text-[13px]"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              <span className="truncate">Sair da Conta</span>
            </button>
          </nav>
        </div>
      </div>

      {/* Profile Footer Card */}
      <div className="rounded-2xl border border-[#3E2B20]/15 bg-[#FFFCF6]/75 p-3">
        <div className="flex items-center gap-2.5">
          {teacher?.avatarUrl ? (
            <OptimizedImage
              src={teacher.avatarUrl}
              alt={displayName}
              className="h-9 w-9 shrink-0 rounded-full border border-[#3E2B20]/20 object-cover"
            />
          ) : (
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-[#3E2B20] to-[#5A4233] text-xs font-extrabold text-[#F6F0E5]">
              {displayName.charAt(0).toUpperCase()}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-extrabold text-[#2C1E16]">{displayName}</p>
            {displayUsername && (
              <p className="truncate text-[11px] text-[#7D6352]">{displayUsername}</p>
            )}
            <p className="mt-0.5 text-[10px] font-bold">
              {hasProfile ? (
                teacher?.status === 'active' ? (
                  <span className="text-[#2E5B37]">● Perfil Ativo</span>
                ) : (
                  <span className="text-[#B54708]">● Aguardando Aprovação</span>
                )
              ) : (
                <span className="text-[#B42318]">● Onboarding Pendente</span>
              )}
            </p>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Mobile / Tablet Top Bar (< lg) */}
      <header className="sticky top-0 z-40 flex items-center justify-between gap-3 border-b border-[#3E2B20]/15 bg-[#F2E9DA]/95 px-4 py-3 backdrop-blur-md lg:hidden">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            aria-label="Abrir menu"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#FFFCF6]/80 text-[#2C1E16] transition-colors hover:bg-white"
          >
            <Menu className="h-5 w-5" />
          </button>
          <Link href="/professor" className="flex min-w-0 items-center gap-2">
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-[#132E20] to-[#2E5B37] p-1">
              <Image
                src="/logoSemfundo.png"
                alt="MeuMonitor AI"
                width={24}
                height={24}
                className="h-full w-full object-contain"
              />
            </div>
            <div className="min-w-0">
              <span className="block truncate font-heading text-sm font-extrabold text-[#2C1E16]">
                MeuMonitor <span className="text-[#2E5B37]">AI</span>
              </span>
              <span className="block text-[9px] font-bold uppercase tracking-[0.12em] text-[#7D6352]">
                Painel do Professor
              </span>
            </div>
          </Link>
        </div>

        <div className="relative flex items-center gap-2">
          <button
            type="button"
            aria-label={
              reportedQuestions.length > 0
                ? `${reportedQuestions.length} questão(ões) reportada(s)`
                : 'Notificações'
            }
            aria-expanded={notificationsOpen}
            onClick={() => setNotificationsOpen((current) => !current)}
            className="relative grid h-11 w-11 place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#FFFCF6]/80 text-[#3E2B20]"
          >
            <Bell className="h-4 w-4" />
            <span
              className={`absolute right-2.5 top-2.5 h-2 w-2 rounded-full ${
                reportedQuestions.length > 0 ? 'bg-[#B42318]' : 'bg-[#2E5B37]'
              }`}
            />
          </button>

          {notificationsOpen && (
            <div className="absolute right-0 top-full z-50 mt-2 w-72 overflow-hidden rounded-2xl border border-[#3E2B20]/15 bg-[#FFFCF7] text-[#2C1E16] shadow-2xl sm:w-80">
              <div className="border-b border-[#3E2B20]/10 bg-[#F2E9DA]/60 px-4 py-3">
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
                <div className="max-h-64 space-y-1 overflow-y-auto p-2">
                  {reportedQuestions.map((notification) => (
                    <button
                      key={`${notification.monitorId}-${notification.questionId}`}
                      type="button"
                      onClick={() => {
                        setNotificationsOpen(false);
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
                          No monitor {notification.monitorName}.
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
      </header>

      {/* Mobile Slide-Over Drawer */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setMobileOpen(false);
          }}
        >
          <div className="fixed inset-0 bg-[#1C1510]/55 backdrop-blur-xs" onClick={() => setMobileOpen(false)} />
          <aside
            aria-label="Menu lateral do professor"
            className="relative z-10 flex h-full w-72 max-w-[85vw] flex-col overflow-y-auto border-r border-[#3E2B20]/20 bg-gradient-to-b from-[#F2E9DA] to-[#ECE1CE] p-4 shadow-2xl"
          >
            {renderSidebarBody()}
          </aside>
        </div>
      )}

      {/* Desktop Sticky Beige Sidebar (lg+) */}
      <aside
        aria-label="Navegação lateral do professor"
        className="hidden w-64 shrink-0 flex-col border-r border-[#3E2B20]/15 bg-gradient-to-b from-[#F2E9DA] to-[#ECE1CE] p-4 lg:sticky lg:top-0 lg:flex lg:h-screen lg:overflow-y-auto"
      >
        {renderSidebarBody()}
      </aside>
    </>
  );
};
