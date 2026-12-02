'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Clock3, CreditCard, Loader2, WalletCards } from 'lucide-react';
import { TeacherSidebar } from '@/modules/teacher/components/TeacherSidebar';
import { TeacherProfileService, type TeacherProfile, type UserInfo } from '@/modules/teacher/services/TeacherProfileService';
import { TeacherPaymentAccountService, type PaymentAccount } from '@/modules/teacher/services/TeacherPaymentAccountService';
import { TeacherSessionError } from '@/modules/teacher/services/TeacherSessionError';
import { TeacherPaymentAccountPanel } from '@/modules/teacher/components/TeacherPaymentAccountPanel';

function statusView(account: PaymentAccount) {
  const status = account.status.toUpperCase();
  if (status === 'APPROVED' || account.generalStatus?.toUpperCase() === 'APPROVED') {
    return {
      label: 'Aprovado',
      className: 'border-emerald-300/70 bg-emerald-50/90 text-emerald-900',
      Icon: CheckCircle2,
    };
  }
  return {
    label: status === 'SUSPENDED' ? 'Suspenso' : 'Em análise',
    className: 'border-amber-300/70 bg-amber-50/90 text-amber-900',
    Icon: Clock3,
  };
}

function Field({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div className="rounded-2xl border border-[#2C1E16]/10 bg-white/65 p-4">
      <span className="block text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#7D6352]">
        {label}
      </span>
      <span className="mt-1 block break-words text-sm font-semibold text-[#132E20]">
        {value || 'Não informado'}
      </span>
    </div>
  );
}

export default function TeacherAccountPage() {
  const router = useRouter();
  const [teacher, setTeacher] = useState<TeacherProfile | null>(null);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [account, setAccount] = useState<PaymentAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);

  useEffect(() => {
    Promise.all([TeacherProfileService.getMyProfile(), TeacherPaymentAccountService.get()])
      .then(([profile, paymentAccount]) => {
        setTeacher(profile.teacher ?? null);
        setUser(profile.user ?? null);
        setAccount(paymentAccount);
      })
      .catch((reason) => {
        if (reason instanceof TeacherSessionError) router.replace('/?login=true&perfil=professor&session=expired');
        else setError(reason instanceof Error ? reason.message : 'Não foi possível carregar os dados da conta.');
      })
      .finally(() => setLoading(false));
  }, [router]);

  if (loading) {
    return (
      <main className="bg-forest-beige-mesh flex min-h-screen items-center justify-center px-4 text-[#2C1E16]">
        <div className="glass-surface-warm flex items-center gap-3 rounded-2xl px-6 py-4 text-sm font-semibold text-[#2C1E16] shadow-[0_14px_34px_-18px_rgba(8,22,14,0.4)]">
          <Loader2 className="h-5 w-5 animate-spin text-[#2E5B37]" />
          Carregando dados da conta...
        </div>
      </main>
    );
  }

  const profile = account?.paymentProfile;
  const status = account ? statusView(account) : null;
  const StatusIcon = status?.Icon;
  const isPaymentPending = !account || account.status.toUpperCase() !== 'APPROVED';

  return (
    <div className="bg-forest-beige-mesh min-h-screen w-full text-[#2C1E16] lg:flex">
      <TeacherSidebar
        teacher={teacher}
        user={user}
        hasProfile={Boolean(teacher)}
        activeSection="account"
        onOpenOnboarding={() => router.push('/professor/perfil')}
        hasPaymentPending={isPaymentPending}
      />

      <div className="min-w-0 flex-1 px-4 py-5 sm:px-6 lg:px-10 lg:py-8">
        <main className="mx-auto w-full max-w-6xl space-y-6">
          {/* Hero Header */}
          <section className="relative overflow-hidden rounded-[22px] border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-5 text-white shadow-[0_20px_48px_-20px_rgba(6,18,12,0.55)] backdrop-blur-md sm:p-7">
            <div className="pointer-events-none absolute -right-14 -top-14 h-48 w-48 rounded-full bg-emerald-400/12 blur-3xl" />
            <div className="relative z-10 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="inline-flex items-center gap-2 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.14em] text-emerald-200">
                  <WalletCards className="h-3.5 w-3.5" />
                  <span>Financeiro &amp; Asaas</span>
                </div>
                <h1 className="mt-2.5 font-heading text-2xl font-extrabold tracking-tight text-white sm:text-3xl">
                  Conta de Recebimento
                </h1>
                <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#E6EADF]/80 sm:text-sm">
                  Acompanhe o status da sua subconta Asaas, seus repasses e os dados cadastrais enviados para validação.
                </p>
              </div>
              <button
                type="button"
                onClick={() => router.push('/professor')}
                className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-xs font-bold text-[#F5F1E8] transition hover:bg-white/18 cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                Voltar ao painel
              </button>
            </div>
          </section>

          <TeacherPaymentAccountPanel teacher={teacher} initialAccount={account} onAccountChange={setAccount} isFormOpen={isPaymentModalOpen} onFormOpenChange={setIsPaymentModalOpen} onSessionExpired={() => router.replace('/?login=true&perfil=professor&session=expired')} />

          {error && (
            <div className="rounded-2xl border border-rose-300/80 bg-rose-50/90 p-4 text-sm font-semibold text-rose-900 backdrop-blur-sm">
              {error}
            </div>
          )}

          {account && status && StatusIcon ? (
            <>
              <section className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-6">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-3">
                    <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border ${status.className}`}>
                      <StatusIcon className="h-5 w-5" />
                    </div>
                    <div>
                      <p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-[#7D6352]">
                        Status do recebimento
                      </p>
                      <h2 className="mt-0.5 font-heading text-xl font-bold text-[#132E20]">{status.label}</h2>
                    </div>
                  </div>
                  <span className="inline-flex w-fit items-center rounded-full border border-[#2C1E16]/12 bg-white/70 px-3.5 py-1.5 text-xs font-bold text-[#5A4233]">
                    {account.environment}
                  </span>
                </div>
                <div className="mt-6 grid gap-3.5 border-t border-[#2C1E16]/10 pt-5 sm:grid-cols-2 lg:grid-cols-3">
                  <Field label="ID da subconta Asaas" value={account.providerAccountId} />
                  <Field label="Wallet ID" value={account.walletId} />
                  <Field label="Revisão" value={account.revision} />
                  <Field label="Status geral" value={account.generalStatus} />
                  <Field label="Informações comerciais" value={account.commercialInfoStatus} />
                  <Field label="Documentação" value={account.documentationStatus} />
                  <Field label="Conta bancária" value={account.bankAccountStatus} />
                  <Field label="Verificado em" value={account.verifiedAt ? new Date(account.verifiedAt).toLocaleString('pt-BR') : null} />
                  <Field label="Último evento" value={account.lastEventAt ? new Date(account.lastEventAt).toLocaleString('pt-BR') : null} />
                </div>
              </section>

              <section className="glass-surface-warm rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-6">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#2E5B37]/12 text-[#2E5B37]">
                    <CreditCard className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-heading text-lg font-bold text-[#132E20]">Dados enviados para o Asaas</h2>
                    <p className="text-xs text-[#5A4233]">Informações cadastrais vinculadas à sua subconta.</p>
                  </div>
                </div>
                {profile ? (
                  <div className="mt-5 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                    <Field label="Nome/Razão social" value={profile.name} />
                    <Field label="E-mail" value={profile.email} />
                    <Field label="CPF/CNPJ" value={profile.cpfCnpj} />
                    <Field label="Data de nascimento" value={profile.birthDate} />
                    <Field label="Tipo de empresa" value={profile.companyType} />
                    <Field label="Celular" value={profile.mobilePhone} />
                    <Field label="Renda/Faturamento mensal" value={profile.incomeValue} />
                    <Field label="Endereço" value={profile.address} />
                    <Field label="Número" value={profile.addressNumber} />
                    <Field label="Complemento" value={profile.complement} />
                    <Field label="Bairro" value={profile.province} />
                    <Field label="CEP" value={profile.postalCode} />
                    <Field label="Site" value={profile.site} />
                  </div>
                ) : (
                  <p className="mt-4 text-sm text-[#5A4233]">Nenhum perfil cadastral encontrado para esta conta.</p>
                )}
              </section>
            </>
          ) : (
            <section className="glass-surface-warm rounded-[22px] border border-amber-400/50 p-6 text-sm font-semibold text-[#5A4233]">
              Ainda não existe uma conta de recebimento configurada. Use o botão acima para iniciar sua subconta no Asaas.
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
