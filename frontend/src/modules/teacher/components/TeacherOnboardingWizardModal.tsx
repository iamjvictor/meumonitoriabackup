'use client';
import { OptimizedImage } from '@/shared';

import React, { useState } from 'react';
import {
  X,
  BookOpen,
  User,
  CheckCircle2,
  Check,
  Camera,
  Globe,
  Sparkles,
  ArrowRight,
  ArrowLeft,
  Loader2,
} from 'lucide-react';
import { TeacherProfileService, TeacherProfile, UserInfo } from '../services/TeacherProfileService';
import { ApiErrorNotice } from '@/shared/errors/ApiErrorNotice';
import { createApiError, normalizeApiError, type ApiError } from '@/shared/errors/api-error';

const InstagramIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect>
    <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path>
    <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line>
  </svg>
);

const YouTubeIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor">
    <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>
  </svg>
);

const TikTokIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor">
    <path d="M12.525 0h3.08c.12 1.05.61 2.06 1.39 2.8 1.07 1.01 2.5 1.57 3.98 1.57v3.13c-1.92-.02-3.76-.7-5.18-1.93v8.52c0 1.56-.5 3.07-1.42 4.31-1.39 1.86-3.62 2.94-5.96 2.87-2.67-.08-5.06-1.57-6.24-3.87-1.18-2.3-.87-5.08.78-7.07 1.54-1.86 3.88-2.82 6.27-2.54v3.25c-1.18-.18-2.37.28-3.13 1.22-.76.94-.9 2.24-.36 3.32.54 1.08 1.68 1.74 2.89 1.67 1.45-.08 2.64-1.2 2.75-2.65V0z"/>
  </svg>
);

interface TeacherOnboardingWizardModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (updatedTeacher: TeacherProfile) => void;
  user?: UserInfo | null;
}

export const TeacherOnboardingWizardModal: React.FC<TeacherOnboardingWizardModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  user,
}) => {
  const [currentStep, setCurrentStep] = useState<number>(2); // 1 = Informacoes (completed), 2 = Perfil, 3 = Redes Sociais, 4 = Status
  const [username, setUsername] = useState('');
  const [area, setArea] = useState('Concursos Públicos');
  const [customArea, setCustomArea] = useState('');
  const [bio, setBio] = useState('');
  const [avatarUrl] = useState('');
  const [instagram, setInstagram] = useState('');
  const [tiktok, setTiktok] = useState('');
  const [youtube, setYoutube] = useState('');
  const [agreedTerms, setAgreedTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  if (!isOpen) return null;

  const areaOptions = [
    'Concursos Públicos',
    'ENEM e Vestibulares',
    'OAB e Carreiras Jurídicas',
    'Residência Médica',
    'Reforço Escolar',
    'Idiomas',
    'Programação e Tecnologia',
    'Outros',
  ];

  const teacherName = user?.fullName || 'Seu Nome';

  const normalizeTeacherSlug = (value: string) => value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');

  const generatedSlug = normalizeTeacherSlug(username) || 'seu-username';

  const handleNextStep = () => {
    setError(null);
    if (currentStep === 2) {
      if (!username.trim()) {
        setError(createApiError('CLIENT_VALIDATION_ERROR', 'Digite seu nome de usuário (slug).', { username: ['Este campo é obrigatório.'] }));
        return;
      }
      if (area === 'Outros' && !customArea.trim()) {
        setError(createApiError('CLIENT_VALIDATION_ERROR', 'Por favor, especifique a sua área de atuação.', { customArea: ['Este campo é obrigatório.'] }));
        return;
      }
      setCurrentStep(3);
    } else if (currentStep === 3) {
      setCurrentStep(4);
    }
  };

  const handlePrevStep = () => {
    setError(null);
    if (currentStep > 2) {
      setCurrentStep(currentStep - 1);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim()) {
      setError(createApiError('CLIENT_VALIDATION_ERROR', 'Por favor, informe seu nome de usuário (slug).', { username: ['Este campo é obrigatório.'] }));
      return;
    }
    if (!agreedTerms) {
      setError(createApiError('CLIENT_VALIDATION_ERROR', 'Você precisa concordar com os termos para concluir.', { agreedTerms: ['Aceite os termos para continuar.'] }));
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const payload: Partial<TeacherProfile> & { agreedTerms: boolean } = {
        username: generatedSlug,
        pageSlug: generatedSlug,
        area: area === 'Outros' ? customArea || 'Geral' : area,
        customArea: area === 'Outros' ? customArea.trim() || undefined : undefined,
        bio: bio.trim() || undefined,
        avatarUrl: avatarUrl.trim() || undefined,
        instagram: instagram.trim() || undefined,
        tiktok: tiktok.trim() || undefined,
        youtube: youtube.trim() || undefined,
        agreedTerms: true,
      };

      const result = await TeacherProfileService.saveOnboardingProfile(payload);
      onSuccess(result);
      onClose();
    } catch (err: unknown) {
      console.warn('Erro ao salvar onboarding do professor:', err instanceof Error ? err.message : err);
      setError(normalizeApiError(err, 'Não foi possível salvar seu perfil. Tente novamente.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[#120D0A]/75 p-3 backdrop-blur-md transition-all animate-fadeIn sm:p-6"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="my-4 flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-[24px] border border-[#4D3B2F] bg-[#241B15] text-[#F5F1E8] shadow-[0_32px_72px_-16px_rgba(10,6,3,0.78)]">
        {/* Top Header Bar with Steps */}
        <div className="flex shrink-0 items-center justify-between border-b border-[#3E2F25] bg-[#1C1510] px-5 py-4 sm:px-6">
          {/* Steps Indicator */}
          <div className="flex flex-wrap items-center gap-3 text-xs font-semibold sm:gap-6">
            {/* Step 1: Informações (Done) */}
            <div className="flex items-center space-x-2 font-bold text-emerald-300">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-[#2E5B37] text-xs text-white">
                <Check className="h-3.5 w-3.5 stroke-[3]" />
              </div>
              <span className="hidden sm:inline">Informações</span>
            </div>

            {/* Step 2: Perfil */}
            <div className={`flex items-center space-x-2 ${currentStep === 2 ? 'font-bold text-[#F5F1E8]' : currentStep > 2 ? 'font-bold text-emerald-300' : 'text-[#9A8472]'}`}>
              <div
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                  currentStep === 2
                    ? 'bg-[#47362A] text-[#F5F1E8] ring-2 ring-[#6BB57F]/50'
                    : currentStep > 2
                      ? 'bg-[#2E5B37] text-white'
                      : 'bg-[#32261E] text-[#9A8472]'
                }`}
              >
                {currentStep > 2 ? <Check className="h-3.5 w-3.5 stroke-[3]" /> : '2'}
              </div>
              <span>Perfil</span>
            </div>

            {/* Step 3: Redes Sociais */}
            <div className={`flex items-center space-x-2 ${currentStep === 3 ? 'font-bold text-[#F5F1E8]' : currentStep > 3 ? 'font-bold text-emerald-300' : 'text-[#9A8472]'}`}>
              <div
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                  currentStep === 3
                    ? 'bg-[#47362A] text-[#F5F1E8] ring-2 ring-[#6BB57F]/50'
                    : currentStep > 3
                      ? 'bg-[#2E5B37] text-white'
                      : 'bg-[#32261E] text-[#9A8472]'
                }`}
              >
                {currentStep > 3 ? <Check className="h-3.5 w-3.5 stroke-[3]" /> : '3'}
              </div>
              <span className="hidden sm:inline">Redes Sociais</span>
            </div>

            {/* Step 4: Status */}
            <div className={`flex items-center space-x-2 ${currentStep === 4 ? 'font-bold text-[#F5F1E8]' : 'text-[#9A8472]'}`}>
              <div
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                  currentStep === 4
                    ? 'bg-[#47362A] text-[#F5F1E8] ring-2 ring-[#6BB57F]/50'
                    : 'bg-[#32261E] text-[#9A8472]'
                }`}
              >
                4
              </div>
              <span className="hidden sm:inline">Status</span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-[#4D3B2F] bg-[#32261E] text-[#D2C2AE] transition-colors hover:bg-[#47362A] hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Step Guide Banner */}
        <div className="mx-5 mt-5 flex items-center space-x-2.5 rounded-2xl border border-[#4D3B2F] bg-[#32261E] px-4 py-3 text-xs font-medium text-[#E6D9C6] sm:mx-6">
          <BookOpen className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>
            {currentStep === 2 && 'Passo 2 de 4: Foto de Perfil, URL Personalizada, Área de Atuação e Biografia.'}
            {currentStep === 3 && 'Passo 3 de 4: Redes Sociais e Canais de Divulgação.'}
            {currentStep === 4 && 'Passo 4 de 4: Aceite de Termos e Conclusão do Cadastro.'}
          </span>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 space-y-6 overflow-y-auto p-5 sm:p-6">
          {error && <ApiErrorNotice error={error} />}

          {/* STEP 2: PERFIL */}
          {currentStep === 2 && (
            <div className="space-y-6">
              {/* Photo & Live Simulation Card */}
              <div className="space-y-4 rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#4D3B2F]/70 pb-3">
                  <span className="text-[11px] font-extrabold uppercase tracking-wider text-[#D2C2AE]">
                    FOTO &amp; USERNAME DO PROFESSOR (URL PERSONALIZADA) *
                  </span>
                  <span className="inline-flex items-center space-x-1 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
                    <Globe className="h-3 w-3 text-emerald-300" />
                    <span>Simulação Live</span>
                  </span>
                </div>

                <div className="flex items-center space-x-4 rounded-xl border border-[#4D3B2F] bg-[#1C1510] p-4">
                  <div className="group relative shrink-0">
                    <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full border-2 border-[#4E9660] bg-[#32261E] text-[#D2C2AE] shadow-inner">
                      {avatarUrl ? (
                        <OptimizedImage src={avatarUrl} alt="Preview Avatar" className="h-full w-full object-cover" />
                      ) : (
                        <User className="h-8 w-8 text-[#9A8472]" />
                      )}
                    </div>
                    <button
                      type="button"
                      className="absolute right-0 bottom-0 flex h-6 w-6 items-center justify-center rounded-full bg-[#2E5B37] text-white shadow transition-colors hover:bg-[#3A7045]"
                      title="Alterar foto de perfil"
                    >
                      <Camera className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="min-w-0 space-y-1 overflow-hidden">
                    <h4 className="text-sm font-bold leading-tight text-[#F5F1E8]">Prof. {teacherName}</h4>
                    <p className="truncate text-xs font-semibold text-emerald-300">@{username || 'username'}</p>
                    <div className="inline-flex max-w-full items-center space-x-1.5 rounded-lg border border-[#4D3B2F] bg-[#241B15] px-3 py-1 text-[11px] font-medium text-[#D2C2AE]">
                      <Globe className="h-3 w-3 shrink-0 text-[#9A8472]" />
                      <span className="truncate">
                        https://meumonitor.ai/p/<strong className="text-[#F5F1E8]">{generatedSlug}</strong>
                      </span>
                    </div>
                  </div>
                </div>

                {/* Username Input with Prefix Box */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#E6D9C6]">
                    Digite seu Username (Slug da URL):
                  </label>
                  <div className="flex flex-col overflow-hidden rounded-xl border border-[#4D3B2F] bg-[#1C1510] transition-colors focus-within:border-[#6BB57F] sm:flex-row">
                    <span className="flex shrink-0 items-center border-b border-[#4D3B2F] bg-[#2B2019] px-3.5 py-2.5 text-xs font-medium text-[#D2C2AE] sm:border-r sm:border-b-0 sm:py-3">
                      https://meumonitor.ai/p/
                    </span>
                    <input
                      type="text"
                      required
                      value={username}
                      maxLength={60}
                      onChange={(e) => setUsername(normalizeTeacherSlug(e.target.value))}
                      placeholder="joaovictor"
                      className="min-h-11 w-full bg-[#1C1510] px-3.5 py-2.5 text-sm font-semibold text-[#F5F1E8] placeholder-[#9A8472] focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Area of Expertise Dropdown */}
              <div>
                <label className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                  ÁREA DE ATUAÇÃO PRINCIPAL *
                </label>
                <div className="relative">
                  <select
                    value={area}
                    onChange={(e) => setArea(e.target.value)}
                    className="min-h-11 w-full cursor-pointer rounded-xl border border-[#4D3B2F] bg-[#1C1510] px-4 py-3 text-sm text-[#F5F1E8] focus:border-[#6BB57F] focus:outline-none"
                  >
                    {areaOptions.map((opt) => (
                      <option key={opt} value={opt} className="bg-[#1C1510] text-[#F5F1E8]">
                        {opt}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {area === 'Outros' && (
                <div>
                  <label className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                    Especifique a Sua Área *
                  </label>
                  <input
                    type="text"
                    required
                    value={customArea}
                    onChange={(e) => setCustomArea(e.target.value)}
                    placeholder="Ex: Pós-graduação em Odontologia"
                    className="min-h-11 w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] px-4 py-3 text-sm text-[#F5F1E8] placeholder-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                  />
                </div>
              )}

              {/* Short Bio */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                    BIOGRAFIA CURTA / APRESENTAÇÃO *
                  </label>
                  <span className="text-[11px] font-semibold text-[#9A8472]">{bio.length}/300 caracteres</span>
                </div>
                <textarea
                  rows={4}
                  maxLength={300}
                  value={bio}
                  onChange={(e) => setBio(e.target.value.slice(0, 300))}
                  placeholder="Ex: Professor especialista em Gramática e Redação para concursos federais há mais de 12 anos. Autor de 3 apostilas preparatórias."
                  className="w-full rounded-2xl border border-[#4D3B2F] bg-[#1C1510] px-4 py-3 text-sm text-[#F5F1E8] placeholder-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* STEP 3: REDES SOCIAIS */}
          {currentStep === 3 && (
            <div className="space-y-5">
              <div className="flex items-center space-x-2 rounded-2xl border border-emerald-400/25 bg-emerald-500/10 p-4 text-xs font-medium text-emerald-200">
                <Sparkles className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>Adicione suas redes sociais para integrar à sua landing page de vendas.</span>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                  Instagram
                </label>
                <div className="relative">
                  <InstagramIcon className="absolute top-3.5 left-3.5 h-4 w-4 text-pink-400" />
                  <input
                    type="text"
                    value={instagram}
                    onChange={(e) => setInstagram(e.target.value)}
                    placeholder="@seu_instagram"
                    className="min-h-11 w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] py-3 pr-4 pl-10 text-sm text-[#F5F1E8] placeholder-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                  Canal no YouTube
                </label>
                <div className="relative">
                  <YouTubeIcon className="absolute top-3.5 left-3.5 h-4 w-4 text-rose-400" />
                  <input
                    type="text"
                    value={youtube}
                    onChange={(e) => setYoutube(e.target.value)}
                    placeholder="canal_prof"
                    className="min-h-11 w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] py-3 pr-4 pl-10 text-sm text-[#F5F1E8] placeholder-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-[#D2C2AE]">
                  TikTok
                </label>
                <div className="relative">
                  <TikTokIcon className="absolute top-3.5 left-3.5 h-4 w-4 text-[#E6D9C6]" />
                  <input
                    type="text"
                    value={tiktok}
                    onChange={(e) => setTiktok(e.target.value)}
                    placeholder="@seu_tiktok"
                    className="min-h-11 w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] py-3 pr-4 pl-10 text-sm text-[#F5F1E8] placeholder-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                  />
                </div>
              </div>
            </div>
          )}

          {/* STEP 4: STATUS & FINALIZAÇÃO */}
          {currentStep === 4 && (
            <div className="space-y-5">
              <div className="space-y-2 rounded-2xl border border-emerald-400/25 bg-[#32261E] p-5 text-xs font-medium text-[#E6D9C6]">
                <div className="flex items-center space-x-2 text-sm font-bold text-emerald-300">
                  <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                  <span>Resumo das Informações do Professor</span>
                </div>
                <ul className="list-disc space-y-1.5 pl-7 text-xs text-[#D2C2AE]">
                  <li><strong className="text-[#F5F1E8]">Nome:</strong> Prof. {teacherName}</li>
                  <li><strong className="text-[#F5F1E8]">Email:</strong> {user?.email || 'Cadastrado'}</li>
                  <li><strong className="text-[#F5F1E8]">Username:</strong> @{username}</li>
                  <li><strong className="text-[#F5F1E8]">Página Pública:</strong> https://meumonitor.ai/p/{generatedSlug}</li>
                  <li><strong className="text-[#F5F1E8]">Área:</strong> {area === 'Outros' ? customArea : area}</li>
                </ul>
              </div>

              <div className="pt-2">
                <label className="flex cursor-pointer items-start space-x-3">
                  <input
                    type="checkbox"
                    checked={agreedTerms}
                    onChange={(e) => setAgreedTerms(e.target.checked)}
                    className="mt-0.5 h-4 w-4 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                  />
                  <span className="text-xs font-medium leading-relaxed text-[#D2C2AE]">
                    Declaro que li e concordo com os Termos de Uso e Política de Privacidade da plataforma MeuMonitor AI para professores.
                  </span>
                </label>
              </div>
            </div>
          )}
        </form>

        {/* Footer Navigation Buttons */}
        <div className="flex shrink-0 items-center justify-between border-t border-[#3E2F25] bg-[#1C1510] px-5 py-4 sm:px-6">
          {currentStep > 2 ? (
            <button
              type="button"
              onClick={handlePrevStep}
              className="flex min-h-11 cursor-pointer items-center space-x-1.5 rounded-xl border border-[#4D3B2F] bg-[#32261E] px-5 py-2.5 text-xs font-bold text-[#E6D9C6] transition-colors hover:bg-[#47362A]"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Voltar</span>
            </button>
          ) : (
            <button
              type="button"
              disabled
              className="flex min-h-11 cursor-not-allowed items-center space-x-1.5 rounded-xl border border-[#3E2F25] bg-[#241B15] px-5 py-2.5 text-xs font-bold text-[#9A8472] opacity-50"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Voltar</span>
            </button>
          )}

          {currentStep < 4 ? (
            <button
              type="button"
              onClick={handleNextStep}
              className="flex min-h-11 cursor-pointer items-center space-x-1.5 rounded-xl bg-[#2E5B37] px-6 py-2.5 text-xs font-bold text-white shadow-md transition-all hover:bg-[#3A7045]"
            >
              <span>Avançar</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting}
              className="flex min-h-11 cursor-pointer items-center space-x-1.5 rounded-xl bg-[#2E5B37] px-6 py-2.5 text-xs font-bold text-white shadow-md transition-all hover:bg-[#3A7045] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Salvando...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4 text-emerald-200" />
                  <span>Concluir Cadastro</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
