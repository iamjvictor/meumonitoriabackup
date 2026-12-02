'use client';

import React from 'react';
import { Sparkles, ArrowRight, CheckCircle2, AlertCircle, UserCheck, Clock, Lock } from 'lucide-react';
import { TeacherProfile } from '../services/TeacherProfileService';

interface TeacherOnboardingBannerProps {
  teacher: TeacherProfile | null;
  hasProfile: boolean;
  hasProducts?: boolean;
  paymentAccountApproved?: boolean;
  paymentAccountStatus?: string | null;
  paymentAccountRejectionReason?: string | null;
  onStartOnboarding: () => void;
  hasBottomExtension?: boolean;
}

type TeacherProgressProfile = TeacherProfile & {
  hasProducts?: boolean;
  monitors?: unknown[];
};

export const TeacherOnboardingBanner: React.FC<TeacherOnboardingBannerProps> = ({
  teacher,
  hasProfile,
  hasProducts,
  paymentAccountApproved = false,
  paymentAccountStatus = null,
  paymentAccountRejectionReason = null,
  onStartOnboarding,
  hasBottomExtension = false,
}) => {
  const progressTeacher = teacher as TeacherProgressProfile | null;
  const hasCreatedProducts = Boolean(
    hasProducts ||
    progressTeacher?.hasProducts ||
    (progressTeacher?.monitors && progressTeacher.monitors.length > 0)
  );

  // Checklist oficial de 4 passos do Professor:
  // 1. Completar Perfil
  // 2. Configurar Conta de Recebimento
  // 3. Perfil em Análise
  // 4. Criar Seu Produto
  const steps = [
    {
      title: 'Completar Perfil',
      done: hasProfile && Boolean(teacher?.username),
      statusText: hasProfile ? 'Perfil cadastrado' : 'Pendente',
    },
    {
      title: 'Conta de Recebimento',
      done: hasProfile && paymentAccountApproved,
      statusText: paymentAccountApproved
        ? 'Aprovada'
        : paymentAccountStatus === 'SUSPENDED'
        ? 'Suspensa'
        : paymentAccountStatus === 'REJECTED'
        ? 'Requer correção'
          : paymentAccountStatus
        ? 'Em análise'
        : 'Configuração pendente',
    },
    {
      title: 'Análise do Perfil',
      done: hasProfile && teacher?.status === 'active',
      inReview: hasProfile && teacher?.status === 'pending',
      statusText: teacher?.status === 'active' ? 'Aprovado' : hasProfile ? 'Em análise' : 'Aguardando envio',
    },
    {
      title: 'Criar Seu Produto',
      done: hasProfile && hasCreatedProducts,
      locked: !hasProfile,
      statusText: hasCreatedProducts
        ? 'Rascunho criado'
        : hasProfile
        ? 'Liberado para criar rascunho'
        : 'Bloqueado (complete o perfil)',
    },
  ];

  const completedCount = steps.filter((s) => s.done).length;
  const progressPercentage = Math.round((completedCount / steps.length) * 100);

  if (hasProfile && teacher?.status === 'active' && hasCreatedProducts) {
    return null; // Oculta o banner quando tudo estiver 100% ativo e configurado
  }

  return (
    <div
      className={`relative w-full overflow-hidden border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-6 text-white shadow-[0_22px_50px_-20px_rgba(6,18,12,0.6)] backdrop-blur-md sm:p-8 ${
        hasBottomExtension ? 'mb-0 rounded-t-[22px] rounded-b-none border-b-0' : 'mb-6 rounded-[22px]'
      }`}
    >
      {/* Background Subtle Pattern Overlay */}
      <div className="pointer-events-none absolute -right-12 -bottom-12 h-64 w-64 rounded-full bg-emerald-400/12 blur-3xl" />

      <div className="relative z-10 flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
        {/* Banner Details */}
        <div className="max-w-2xl space-y-3">
          <div className="inline-flex items-center space-x-2 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3 py-1 text-xs font-semibold text-emerald-200 backdrop-blur-md">
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {!hasProfile
                ? 'Passo 1: Complete seu Perfil'
                : teacher?.status === 'pending'
                ? 'Perfil Enviado para Análise'
                : teacher?.status === 'active'
                ? 'Pronto! Crie seu Produto'
                : 'Aprovado! Configure seu Recebimento'}
            </span>
          </div>

          <h2 className="font-heading text-2xl font-bold tracking-tight text-white sm:text-3xl">
            {!hasProfile
              ? 'Complete seu perfil para enviar para análise'
              : teacher?.status === 'pending'
              ? 'Seu perfil está em análise pela nossa equipe'
              : teacher?.status === 'active'
              ? 'Seu perfil foi aprovado! Crie seu primeiro produto'
              : paymentAccountStatus === 'REJECTED' || paymentAccountStatus === 'SUSPENDED'
              ? 'Regularize sua conta de recebimento'
              : 'Seu perfil foi aprovado! Configure seu recebimento'}
          </h2>

          <p className="text-sm leading-relaxed text-[#E6EADF]/85">
            {!hasProfile
              ? 'Para começar a vender e criar seus assistentes IA de estudo, preencha seus dados de perfil e configure sua conta de recebimento. Seu perfil passará por análise antes da liberação total.'
              : teacher?.status === 'pending'
              ? 'Seu perfil está em análise. Você já pode criar monitores como rascunho; para publicar, será necessário aprovar o perfil e a conta de recebimento Asaas.'
              : teacher?.status === 'active' && paymentAccountApproved
              ? 'Parabéns! Seu perfil e sua conta de recebimento foram aprovados. Você já pode criar e publicar produtos.'
              : paymentAccountStatus === 'REJECTED' || paymentAccountStatus === 'SUSPENDED'
              ? paymentAccountRejectionReason || 'A conta de recebimento precisa ser regularizada para liberar seus produtos.'
              : 'Seu perfil foi aprovado. Você já pode criar monitores. Configure sua conta de recebimento para receber os repasses das vendas.'}
          </p>

          {/* Progress Bar */}
          <div className="max-w-md pt-2">
            <div className="mb-1.5 flex justify-between text-xs font-semibold text-[#D6DDD0]">
              <span>Progresso do Setup</span>
              <span>{progressPercentage}% Concluído</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/12">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#4E9660] to-[#76D69B] transition-all duration-500"
                style={{ width: `${progressPercentage}%` }}
              />
            </div>
          </div>
        </div>

        {/* Action Button & Checklist */}
        <div className="flex shrink-0 flex-col items-start justify-between gap-4 sm:flex-row lg:flex-col lg:items-end">
          <button
            type="button"
            onClick={onStartOnboarding}
            className="flex min-h-11 w-full items-center justify-center space-x-2 rounded-xl bg-[#F5F1E8] px-6 py-3 text-sm font-bold text-[#132E20] shadow-lg transition-all hover:bg-white cursor-pointer sm:w-auto"
          >
            <UserCheck className="h-4 w-4 text-[#2E5B37]" />
            <span>{!hasProfile ? 'Completar Perfil do Professor' : 'Editar Dados do Perfil'}</span>
            <ArrowRight className="h-4 w-4 text-[#132E20]" />
          </button>

          {/* Steps Checklist Summary */}
          <div className="w-full space-y-2 rounded-2xl border border-white/15 bg-white/8 p-4 text-xs text-[#E6EADF] shadow-inner backdrop-blur-md sm:w-auto">
            <span className="mb-1 block text-[10px] font-extrabold uppercase tracking-wider text-emerald-300">
              Checklist de Ativação
            </span>
            {steps.map((step, idx) => (
              <div key={idx} className="flex items-center space-x-2.5">
                {step.done ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                ) : step.inReview ? (
                  <Clock className="h-4 w-4 shrink-0 animate-pulse text-amber-300" />
                ) : step.locked ? (
                  <Lock className="h-4 w-4 shrink-0 text-white/45" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
                )}
                <div className="flex flex-col">
                  <span className={step.done ? 'font-medium text-white/70 line-through' : 'font-bold text-white'}>
                    {idx + 1}. {step.title}
                  </span>
                  <span className="text-[10px] font-medium text-white/60">
                    {step.statusText}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
