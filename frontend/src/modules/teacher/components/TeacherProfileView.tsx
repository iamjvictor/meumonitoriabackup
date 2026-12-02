'use client';
import { OptimizedImage, ImageCropModal } from '@/shared';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { 
  User, 
  Camera, 
  Trash2, 
  Save, 
  ArrowLeft, 
  CheckCircle2, 
  AlertCircle, 
  AlertTriangle,
  X, 
  Globe, 
  AtSign, 
  Video, 
  PlayCircle, 
  Mail, 
  Phone, 
  Briefcase,
  Loader2,
  Crop,
  Image as ImageIcon
} from 'lucide-react';
import { TeacherProfile, TeacherProfileService, UserInfo } from '../services/TeacherProfileService';
import { TeacherSessionError } from '../services/TeacherSessionError';
import { TeacherSidebar } from './TeacherSidebar';

interface TeacherProfileViewProps {
  initialTeacher?: TeacherProfile | null;
  initialUser?: UserInfo | null;
}

const AREAS = [
  'Medicina & Enem',
  'Concursos Públicos',
  'Exame da OAB / Direito',
  'Idiomas & Lingua Estrangeira',
  'Exatas & Engenharia',
  'Negócios & Carreira',
  'Outros'
];

function formatPhone(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 11);
  if (digits.length <= 2) return digits.length > 0 ? `(${digits}` : '';
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

export const TeacherProfileView: React.FC<TeacherProfileViewProps> = ({
  initialTeacher,
  initialUser,
}) => {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bannerInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadedTeacher, setLoadedTeacher] = useState<TeacherProfile | null>(initialTeacher ?? null);
  const [loadedUser, setLoadedUser] = useState<UserInfo | null>(initialUser ?? null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showErrorModal, setShowErrorModal] = useState(false);

  // Crop Modal State
  const [isCropModalOpen, setIsCropModalOpen] = useState(false);
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [cropType, setCropType] = useState<'avatar' | 'banner'>('avatar');

  // Form State
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [username, setUsername] = useState('');
  const [area, setArea] = useState('Medicina & Enem');
  const [customArea, setCustomArea] = useState('');
  const [bio, setBio] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [bannerUrl, setBannerUrl] = useState<string | null>(null);
  const [instagram, setInstagram] = useState('');
  const [tiktok, setTiktok] = useState('');
  const [youtube, setYoutube] = useState('');

  // Carrega dados iniciais do perfil
  useEffect(() => {
    const loadProfile = async () => {
      setLoading(true);
      try {
        let prof: TeacherProfile | null = initialTeacher || null;
        let fetchedUser: UserInfo | null = initialUser || null;

        // Sempre busca o perfil atualizado do professor logado no backend
        const res = await TeacherProfileService.getMyProfile();
        if (res.teacher) {
          prof = res.teacher;
        } else if (!initialTeacher) {
          // Se não há perfil criado no backend para esta conta, não usa cache legado
          prof = null;
        }

        if (res.user) {
          fetchedUser = res.user;
        }

        setLoadedTeacher(prof);
        setLoadedUser(fetchedUser);

        const nameVal = prof?.fullName || fetchedUser?.fullName || '';
        const emailVal = prof?.email || fetchedUser?.email || '';

        setFullName(nameVal);
        setEmail(emailVal);
        setPhone(formatPhone(prof?.phone || ''));
        setUsername(prof?.username || prof?.pageSlug || '');
        setArea(prof?.area || 'Medicina & Enem');
        setCustomArea(prof?.customArea || '');
        setBio(prof?.bio || '');
        setAvatarUrl(prof?.avatarUrl || null);
        setBannerUrl(prof?.bannerUrl || null);
        setInstagram(prof?.instagram || '');
        setTiktok(prof?.tiktok || '');
        setYoutube(prof?.youtube || '');
      } catch (err) {
        if (err instanceof TeacherSessionError) {
          router.replace('/?login=true&perfil=professor&session=expired');
          return;
        }
        console.error('Erro ao carregar dados do perfil:', err);
      } finally {
        setLoading(false);
      }
    };

    loadProfile();
  }, [initialTeacher, initialUser, router]);

  // Manipulador de upload de foto de perfil
  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      const msg = 'A imagem deve ter no máximo 5MB.';
      setErrorMessage(msg);
      setShowErrorModal(true);
      return;
    }

    const reader = new FileReader();
    reader.onloadend = () => {
      setCropImageSrc(reader.result as string);
      setCropType('avatar');
      setIsCropModalOpen(true);
      if (fileInputRef.current) fileInputRef.current.value = '';
    };
    reader.readAsDataURL(file);
  };

  const handleRemovePhoto = () => {
    setAvatarUrl(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Manipulador de upload de banner
  const handleBannerUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      const msg = 'A imagem da capa deve ter no máximo 5MB.';
      setErrorMessage(msg);
      setShowErrorModal(true);
      return;
    }

    const reader = new FileReader();
    reader.onloadend = () => {
      setCropImageSrc(reader.result as string);
      setCropType('banner');
      setIsCropModalOpen(true);
      if (bannerInputRef.current) bannerInputRef.current.value = '';
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveBanner = () => {
    setBannerUrl(null);
    if (bannerInputRef.current) bannerInputRef.current.value = '';
  };

  // Confirmação do recorte vindo do modal
  const handleConfirmCrop = (croppedDataUrl: string) => {
    if (cropType === 'avatar') {
      setAvatarUrl(croppedDataUrl);
      setSuccessMessage('Nova foto de perfil ajustada! Clique em "Salvar Alterações" para aplicar.');
    } else {
      setBannerUrl(croppedDataUrl);
      setSuccessMessage('Nova foto de capa ajustada! Clique em "Salvar Alterações" para aplicar.');
    }
    setIsCropModalOpen(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSuccessMessage(null);
    setErrorMessage(null);

    const cleanUsername = username.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');

    if (!fullName.trim()) {
      const msg = 'Por favor, informe seu nome completo.';
      setErrorMessage(msg);
      setShowErrorModal(true);
      setSaving(false);
      return;
    }

    if (!cleanUsername) {
      const msg = 'Por favor, escolha um nome de usuário válido.';
      setErrorMessage(msg);
      setShowErrorModal(true);
      setSaving(false);
      return;
    }

    try {
      const payload: Partial<TeacherProfile> = {
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        username: cleanUsername,
        pageSlug: cleanUsername,
        area,
        customArea: area === 'Outros' ? customArea.trim() : null,
        bio: bio.trim(),
        avatarUrl,
        bannerUrl,
        instagram: instagram.trim(),
        tiktok: tiktok.trim(),
        youtube: youtube.trim(),
      };

      await TeacherProfileService.updateProfile(payload);
      setSuccessMessage('Seu perfil foi atualizado com sucesso! Redirecionando...');
      
      setTimeout(() => {
        router.push('/professor');
      }, 500);
    } catch (err: unknown) {
      if (err instanceof TeacherSessionError) {
        router.replace('/?login=true&perfil=professor&session=expired');
        return;
      }
      console.error('Erro ao atualizar perfil:', err);
      const msg = err instanceof Error ? err.message : 'Ocorreu um erro ao salvar as alterações. Tente novamente.';
      setErrorMessage(msg);
      setShowErrorModal(true);
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <main className="bg-forest-beige-mesh flex min-h-screen items-center justify-center px-4 text-[#2C1E16]">
        <div className="glass-surface-warm flex items-center gap-3 rounded-2xl px-6 py-4 text-sm font-semibold text-[#2C1E16] shadow-[0_14px_34px_-18px_rgba(8,22,14,0.4)]">
          <Loader2 className="h-5 w-5 animate-spin text-[#2E5B37]" />
          <span>Carregando seu perfil...</span>
        </div>
      </main>
    );
  }

  return (
    <div className="bg-forest-beige-mesh min-h-screen w-full text-[#2C1E16] lg:flex">
      <TeacherSidebar
        teacher={loadedTeacher}
        user={loadedUser}
        hasProfile={Boolean(loadedTeacher)}
        activeSection="profile"
      />

      <div className="min-w-0 flex-1 px-4 py-5 pb-16 sm:px-6 lg:px-10 lg:py-8">
        <div className="mx-auto w-full max-w-5xl space-y-6">
          {/* Hero Header */}
          <section className="relative overflow-hidden rounded-[22px] border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-5 text-white shadow-[0_20px_48px_-20px_rgba(6,18,12,0.55)] backdrop-blur-md sm:p-7">
            <div className="pointer-events-none absolute -right-14 -top-14 h-48 w-48 rounded-full bg-emerald-400/12 blur-3xl" />
            <div className="relative z-10 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <span className="inline-flex items-center rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.14em] text-emerald-200">
                  Configurações de Conta
                </span>
                <h1 className="mt-2.5 font-heading text-2xl font-extrabold tracking-tight text-white sm:text-3xl">
                  Perfil do Professor
                </h1>
                <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#E6EADF]/80 sm:text-sm">
                  Atualize sua foto de exibição, dados acadêmicos e links sociais para apresentar uma página profissional aos seus alunos.
                </p>
              </div>
              <Link
                href="/professor"
                className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-xs font-bold text-[#F5F1E8] transition hover:bg-white/18"
              >
                <ArrowLeft className="h-4 w-4" />
                <span>Voltar ao Painel</span>
              </Link>
            </div>
          </section>

          {/* Feedback Banners */}
          {successMessage && (
            <div className="flex items-start space-x-3 rounded-2xl border border-emerald-300/80 bg-emerald-50/95 p-4 text-emerald-950 shadow-sm backdrop-blur-sm animate-fadeIn">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#2E5B37]" />
              <div className="text-xs font-semibold sm:text-sm">{successMessage}</div>
            </div>
          )}

          {errorMessage && (
            <div className="flex items-start space-x-3 rounded-2xl border border-rose-300/80 bg-rose-50/95 p-4 text-rose-950 shadow-sm backdrop-blur-sm animate-fadeIn">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" />
              <div className="text-xs font-semibold sm:text-sm">{errorMessage}</div>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Card 1: Foto de Perfil */}
            <div className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
              <h2 className="mb-1 flex items-center space-x-2 font-heading text-lg font-bold text-[#132E20]">
                <Camera className="h-5 w-5 text-[#2E5B37]" />
                <span>Foto de Perfil</span>
              </h2>
              <p className="mb-6 text-xs text-[#5A4233]">
                Sua foto será exibida no painel de controle e na página pública dos seus assistentes de IA.
              </p>

              <div className="flex flex-col items-center space-y-4 sm:flex-row sm:space-y-0 sm:space-x-6">
                {/* Avatar Box */}
                <div className="group relative shrink-0">
                  {avatarUrl ? (
                    <OptimizedImage
                      src={avatarUrl}
                      alt="Foto de Perfil"
                      className="h-28 w-28 rounded-full border-4 border-white/80 object-cover shadow-md"
                    />
                  ) : (
                    <div className="flex h-28 w-28 items-center justify-center rounded-full border-4 border-white/80 bg-gradient-to-tr from-[#132E20] to-[#2E5B37] text-3xl font-extrabold text-white shadow-md">
                      {fullName ? fullName.charAt(0).toUpperCase() : <User className="h-12 w-12 text-white/80" />}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="absolute right-0 bottom-0 cursor-pointer rounded-full bg-[#132E20] p-2.5 text-white shadow-lg transition-transform hover:scale-110 hover:bg-[#2E5B37]"
                    title="Alterar foto"
                  >
                    <Camera className="h-4 w-4" />
                  </button>
                </div>

                {/* Upload Actions */}
                <div className="flex flex-col space-y-2 text-center sm:text-left">
                  <input
                    type="file"
                    ref={fileInputRef}
                    onChange={handleImageUpload}
                    accept="image/png, image/jpeg, image/webp"
                    className="hidden"
                  />

                  <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="min-h-10 cursor-pointer rounded-xl bg-[#132E20] px-4 py-2 text-xs font-bold text-white shadow-sm transition-all hover:bg-[#2E5B37]"
                    >
                      Carregar nova foto
                    </button>

                    {avatarUrl && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setCropImageSrc(avatarUrl);
                            setCropType('avatar');
                            setIsCropModalOpen(true);
                          }}
                          className="flex min-h-10 cursor-pointer items-center space-x-1.5 rounded-xl border border-[#2C1E16]/15 bg-white/80 px-3.5 py-2 text-xs font-semibold text-[#2C1E16] transition-all hover:bg-white"
                          title="Ajustar enquadramento e corte"
                        >
                          <Crop className="h-3.5 w-3.5 text-[#5A4233]" />
                          <span>Ajustar corte</span>
                        </button>

                        <button
                          type="button"
                          onClick={handleRemovePhoto}
                          className="flex min-h-10 cursor-pointer items-center space-x-1 rounded-xl border border-rose-300/70 bg-rose-50/90 px-4 py-2 text-xs font-semibold text-rose-700 transition-all hover:bg-rose-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Remover</span>
                        </button>
                      </>
                    )}
                  </div>

                  <span className="text-[11px] text-[#7D6352]">
                    Formatos aceitos: JPG, PNG ou WEBP. Tamanho máximo: 5MB.
                  </span>
                </div>
              </div>
            </div>

            {/* Card: Foto de Capa (Banner da Página de Vendas) */}
            <div className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
              <h2 className="mb-1 flex items-center space-x-2 font-heading text-lg font-bold text-[#132E20]">
                <ImageIcon className="h-5 w-5 text-[#2E5B37]" />
                <span>Foto de Capa (Banner da Página de Vendas)</span>
              </h2>
              <p className="mb-6 text-xs text-[#5A4233]">
                Esta imagem será exibida como o cabeçalho de destaque no topo da sua página pública de vendas dos seus assistentes de IA.
              </p>

              <div className="space-y-4">
                {/* Banner Preview Box */}
                <div
                  className={`group relative flex h-36 items-center justify-center overflow-hidden rounded-2xl border-2 border-dashed border-[#2C1E16]/20 text-white shadow-inner sm:h-48 ${
                    !bannerUrl ? 'bg-gradient-to-r from-[#1F130B] via-[#362114] to-[#4E2E1C]' : 'bg-[#2A1810]'
                  }`}
                >
                  {bannerUrl ? (
                    <>
                      <OptimizedImage
                        src={bannerUrl}
                        alt="Foto de Capa da Página de Vendas"
                        className="h-full w-full object-cover"
                      />
                      <div className="absolute inset-0 flex flex-wrap items-center justify-center gap-2.5 bg-black/45 p-3 opacity-0 backdrop-blur-[1px] transition-opacity group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => bannerInputRef.current?.click()}
                          className="flex cursor-pointer items-center space-x-1.5 rounded-xl bg-[#132E20] px-3.5 py-2 text-xs font-bold text-white shadow-md transition-all hover:bg-[#2E5B37]"
                        >
                          <Camera className="h-4 w-4" />
                          <span>Alterar Capa</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCropImageSrc(bannerUrl);
                            setCropType('banner');
                            setIsCropModalOpen(true);
                          }}
                          className="flex cursor-pointer items-center space-x-1.5 rounded-xl bg-[#F5F1E8] px-3.5 py-2 text-xs font-bold text-[#2C1E16] shadow-md transition-all hover:bg-white"
                        >
                          <Crop className="h-4 w-4 text-[#5A4233]" />
                          <span>Ajustar Corte</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleRemoveBanner}
                          className="flex cursor-pointer items-center space-x-1.5 rounded-xl bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 shadow-md transition-all hover:bg-rose-100"
                        >
                          <Trash2 className="h-4 w-4" />
                          <span>Remover</span>
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-col items-center p-6 text-center">
                      <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-amber-400/25 bg-white/10">
                        <ImageIcon className="h-6 w-6 text-amber-200" />
                      </div>
                      <span className="text-sm font-bold text-white">Nenhuma foto de capa definida</span>
                      <span className="mt-1 max-w-md text-xs text-amber-100/80">
                        Sua página pública de vendas exibirá a imagem da sua foto de capa limpa em destaque.
                      </span>
                    </div>
                  )}
                </div>

                {/* Upload Actions & Guidelines */}
                <div className="flex flex-col justify-between gap-3 pt-2 sm:flex-row sm:items-center">
                  <input
                    type="file"
                    ref={bannerInputRef}
                    onChange={handleBannerUpload}
                    accept="image/png, image/jpeg, image/webp"
                    className="hidden"
                  />

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => bannerInputRef.current?.click()}
                      className="flex min-h-10 cursor-pointer items-center space-x-1.5 rounded-xl bg-[#132E20] px-4 py-2 text-xs font-bold text-white shadow-sm transition-all hover:bg-[#2E5B37]"
                    >
                      <Camera className="h-4 w-4" />
                      <span>{bannerUrl ? 'Alterar foto de capa' : 'Carregar foto de capa'}</span>
                    </button>

                    {bannerUrl && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setCropImageSrc(bannerUrl);
                            setCropType('banner');
                            setIsCropModalOpen(true);
                          }}
                          className="flex min-h-10 cursor-pointer items-center space-x-1.5 rounded-xl border border-[#2C1E16]/15 bg-white/80 px-3.5 py-2 text-xs font-semibold text-[#2C1E16] transition-all hover:bg-white"
                          title="Ajustar enquadramento e corte da capa"
                        >
                          <Crop className="h-3.5 w-3.5 text-[#5A4233]" />
                          <span>Ajustar corte</span>
                        </button>

                        <button
                          type="button"
                          onClick={handleRemoveBanner}
                          className="flex min-h-10 cursor-pointer items-center space-x-1 rounded-xl border border-rose-300/70 bg-rose-50/90 px-4 py-2 text-xs font-semibold text-rose-700 transition-all hover:bg-rose-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Remover</span>
                        </button>
                      </>
                    )}
                  </div>

                  <span className="text-[11px] text-[#7D6352]">
                    Recomendado: 1200x400px. Formatos: JPG, PNG ou WEBP (máx. 5MB).
                  </span>
                </div>
              </div>
            </div>

            {/* Card 2: Informações Pessoais e de Contato */}
            <div className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
              <h2 className="mb-1 flex items-center space-x-2 font-heading text-lg font-bold text-[#132E20]">
                <User className="h-5 w-5 text-[#2E5B37]" />
                <span>Informações Pessoais</span>
              </h2>
              <p className="mb-6 text-xs text-[#5A4233]">
                Dados fundamentais para identificação da sua conta e comunicações com alunos.
              </p>

              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                {/* Nome Completo */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Nome Completo *</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Prof. João Silva"
                      required
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <User className="absolute top-3.5 left-3.5 h-4 w-4 text-[#7D6352]" />
                  </div>
                </div>

                {/* Email */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">E-mail Principal *</label>
                  <div className="relative">
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="professor@email.com"
                      required
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <Mail className="absolute top-3.5 left-3.5 h-4 w-4 text-[#7D6352]" />
                  </div>
                </div>

                {/* Telefone / WhatsApp */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Telefone / WhatsApp</label>
                  <div className="relative">
                    <input
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(formatPhone(e.target.value))}
                      placeholder="(11) 99999-9999"
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <Phone className="absolute top-3.5 left-3.5 h-4 w-4 text-[#7D6352]" />
                  </div>
                </div>

                {/* Nome de Usuário / Slug */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Nome de Usuário / Link da Página *</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="prof-joao"
                      required
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <Globe className="absolute top-3.5 left-3.5 h-4 w-4 text-[#7D6352]" />
                  </div>
                  {username && (
                    <p className="mt-1 text-[11px] font-semibold text-[#2E5B37]">
                      Sua página: <span className="underline">meumonitor.ai/p/@{username.toLowerCase().replace(/[^a-z0-9_-]/g, '')}</span>
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Card 3: Perfil Acadêmico e Biografia */}
            <div className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
              <h2 className="mb-1 flex items-center space-x-2 font-heading text-lg font-bold text-[#132E20]">
                <Briefcase className="h-5 w-5 text-[#2E5B37]" />
                <span>Área de Atuação e Biografia</span>
              </h2>
              <p className="mb-6 text-xs text-[#5A4233]">
                Apresente suas qualificações para transmitir confiança aos estudantes.
              </p>

              <div className="space-y-5">
                {/* Área Principal */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Área de Ensino Principal</label>
                  <select
                    value={area}
                    onChange={(e) => setArea(e.target.value)}
                    className="min-h-11 w-full cursor-pointer rounded-xl border border-[#2C1E16]/15 bg-white/80 px-4 py-3 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                  >
                    {AREAS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </div>

                {area === 'Outros' && (
                  <div>
                    <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Especifique sua Área</label>
                    <input
                      type="text"
                      value={customArea}
                      onChange={(e) => setCustomArea(e.target.value)}
                      placeholder="Ex: Programação, Música, Filosofia"
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 px-4 py-3 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                  </div>
                )}

                {/* Biografia */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="block text-xs font-bold text-[#2C1E16]">Mini Biografia / Apresentação</label>
                    <span className="text-[11px] font-semibold text-[#7D6352]">{bio.length}/300 caracteres</span>
                  </div>
                  <textarea
                    rows={4}
                    maxLength={300}
                    value={bio}
                    onChange={(e) => setBio(e.target.value.slice(0, 300))}
                    placeholder="Escreva um breve resumo da sua experiência de ensino, conquistas de alunos e metodologia..."
                    className="w-full resize-y rounded-xl border border-[#2C1E16]/15 bg-white/80 px-4 py-3 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                  />
                </div>
              </div>
            </div>

            {/* Card 4: Redes Sociais */}
            <div className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
              <h2 className="mb-1 flex items-center space-x-2 font-heading text-lg font-bold text-[#132E20]">
                <Globe className="h-5 w-5 text-[#2E5B37]" />
                <span>Redes Sociais &amp; Presença Digital</span>
              </h2>
              <p className="mb-6 text-xs text-[#5A4233]">
                Adicione os perfis onde seus alunos podem encontrar mais sobre seu conteúdo.
              </p>

              <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
                {/* Instagram */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Instagram</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={instagram}
                      onChange={(e) => setInstagram(e.target.value)}
                      placeholder="@seu.instagram"
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <AtSign className="absolute top-3.5 left-3.5 h-4 w-4 text-pink-600" />
                  </div>
                </div>

                {/* TikTok */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">TikTok</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={tiktok}
                      onChange={(e) => setTiktok(e.target.value)}
                      placeholder="@seu.tiktok"
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <Video className="absolute top-3.5 left-3.5 h-4 w-4 text-[#2C1E16]" />
                  </div>
                </div>

                {/* YouTube */}
                <div>
                  <label className="mb-1.5 block text-xs font-bold text-[#2C1E16]">Canal do YouTube</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={youtube}
                      onChange={(e) => setYoutube(e.target.value)}
                      placeholder="youtube.com/@seuCanal"
                      className="min-h-11 w-full rounded-xl border border-[#2C1E16]/15 bg-white/80 py-3 pr-4 pl-10 text-sm font-medium text-[#2C1E16] transition-all focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/20"
                    />
                    <PlayCircle className="absolute top-3.5 left-3.5 h-4 w-4 text-red-600" />
                  </div>
                </div>
              </div>
            </div>

            {/* Action Bar Footer */}
            <div className="glass-surface-warm flex flex-col-reverse items-stretch justify-end gap-3 rounded-[20px] p-4 sm:flex-row sm:items-center">
              <Link
                href="/professor"
                className="inline-flex min-h-11 items-center justify-center rounded-xl border border-[#2C1E16]/15 bg-white/80 px-6 py-3 text-xs font-bold text-[#5A4233] transition-colors hover:bg-white sm:text-sm"
              >
                Cancelar
              </Link>

              <button
                type="submit"
                disabled={saving}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center space-x-2 rounded-xl bg-[#132E20] px-7 py-3 text-xs font-bold text-white shadow-md transition-all hover:bg-[#2E5B37] disabled:opacity-50 sm:text-sm"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Salvando...</span>
                  </>
                ) : (
                  <>
                    <Save className="h-4 w-4" />
                    <span>Salvar Alterações</span>
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Modal de Avisos e Erros (Tema Espresso) */}
      {showErrorModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#120D0A]/75 p-4 backdrop-blur-md animate-fadeIn"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowErrorModal(false);
          }}
        >
          <div className="relative flex w-full max-w-md flex-col items-center rounded-[24px] border border-[#4D3B2F] bg-[#241B15] p-6 text-center text-[#F5F1E8] shadow-[0_32px_72px_-16px_rgba(10,6,3,0.78)] animate-scaleUp">
            <button
              type="button"
              onClick={() => setShowErrorModal(false)}
              aria-label="Fechar"
              className="absolute top-4 right-4 flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl border border-[#4D3B2F] bg-[#32261E] text-[#D2C2AE] transition-colors hover:bg-[#47362A] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-amber-500/35 bg-amber-500/15 text-amber-400">
              <AlertTriangle className="h-7 w-7" />
            </div>
            <h3 className="mb-2 font-heading text-lg font-extrabold text-[#F5F1E8]">
              Atenção ao Salvar Alterações
            </h3>
            <p className="mb-6 text-xs font-medium leading-relaxed text-[#D2C2AE] sm:text-sm">
              {errorMessage || 'Ocorreu um erro ao salvar as alterações do seu perfil. Verifique os campos e tente novamente.'}
            </p>
            <button
              type="button"
              onClick={() => setShowErrorModal(false)}
              className="min-h-11 w-full cursor-pointer rounded-xl bg-[#2E5B37] py-3 text-xs font-bold text-white shadow-md transition-all hover:bg-[#3A7045] sm:text-sm"
            >
              Entendido
            </button>
          </div>
        </div>
      )}

      {/* Modal para redimensionar e recortar Foto de Perfil ou Capa */}
      <ImageCropModal
        isOpen={isCropModalOpen}
        imageSrc={cropImageSrc}
        cropType={cropType}
        title={cropType === 'avatar' ? 'Enquadrar Foto de Perfil' : 'Enquadrar Foto de Capa (Banner)'}
        onClose={() => setIsCropModalOpen(false)}
        onConfirm={handleConfirmCrop}
      />
    </div>
  );
};
