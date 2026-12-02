'use client';

import React, { useEffect, useState, useCallback } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  CreditCard,
  Loader2,
  ShieldCheck,
  UserCheck,
  Wallet,
  MapPin,
  X,
  Check,
} from 'lucide-react';
import type { TeacherProfile } from '../services/TeacherProfileService';
import {
  TeacherPaymentAccountService,
  PaymentAccountApiError,
  type PaymentAccount,
  type PaymentAccountInput,
} from '../services/TeacherPaymentAccountService';
import { TeacherSessionError } from '../services/TeacherSessionError';
import { TeacherPaymentOverviewService, type PaymentAccountOverview } from '../services/TeacherPaymentOverviewService';
import { formatPaymentAmount, getDashboardUrl, getPaymentAccountStatusCopy, isRetryablePaymentOverviewError } from '../utils/payment-account-overview';

type Props = {
  teacher: TeacherProfile | null;
  onSessionExpired?: () => void;
  onAccountChange?: (account: PaymentAccount | null) => void;
  onAccountLoaded?: () => void;
  isFormOpen?: boolean;
  onFormOpenChange?: (open: boolean) => void;
  initialAccount?: PaymentAccount | null;
  variant?: 'standalone' | 'extension' | 'compact';
};

function formatPhone(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 11);
  if (digits.length <= 2) return digits.length > 0 ? `(${digits}` : '';
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

function formatCpfCnpj(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 14);
  if (digits.length <= 11) {
    if (digits.length <= 3) return digits;
    if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
    if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length <= 2) return digits;
  if (digits.length <= 5) return `${digits.slice(0, 2)}.${digits.slice(2)}`;
  if (digits.length <= 8) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5)}`;
  if (digits.length <= 12) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8)}`;
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
}

function formatCep(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

function formatBirthDate(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4, 8)}`;
}

function toDisplayBirthDate(value: string | undefined | null) {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-');
    return `${d}/${m}/${y}`;
  }
  return formatBirthDate(value);
}

function formatCurrency(value: number | string): string {
  if (value === '' || value === undefined || value === null) return '';
  const num = typeof value === 'number' ? value : Number(value.replace(/\D/g, '')) / 100;
  if (isNaN(num) || num === 0) return '';
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    minimumFractionDigits: 2,
  }).format(num);
}

function isValidCpf(cpf: string): boolean {
  const digits = cpf.replace(/\D/g, '');
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(digits[i]) * (10 - i);
  let rem = (sum * 10) % 11;
  if (rem === 10) rem = 0;
  if (rem !== Number(digits[9])) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(digits[i]) * (11 - i);
  rem = (sum * 10) % 11;
  if (rem === 10) rem = 0;
  return rem === Number(digits[10]);
}

function isValidCnpj(cnpj: string): boolean {
  const digits = cnpj.replace(/\D/g, '');
  if (digits.length !== 14 || /^(\d)\1{13}$/.test(digits)) return false;
  const calc = (len: number) => {
    let sum = 0;
    let weight = len === 12 ? 5 : 6;
    for (let i = 0; i < len; i++) {
      sum += Number(digits[i]) * weight--;
      if (weight < 2) weight = 9;
    }
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };
  return calc(12) === Number(digits[12]) && calc(13) === Number(digits[13]);
}

function validateBirthDate(birthDate: string): { valid: boolean; error?: string; formatted?: string } {
  const digits = birthDate.replace(/\D/g, '');
  if (digits.length !== 8) {
    return { valid: false, error: 'Informe a data completa no formato DD/MM/AAAA.' };
  }
  const day = Number(digits.slice(0, 2));
  const month = Number(digits.slice(2, 4));
  const year = Number(digits.slice(4, 8));
  const now = new Date();
  const currentYear = now.getFullYear();

  if (month < 1 || month > 12) return { valid: false, error: 'Mês de nascimento inválido.' };
  if (day < 1 || day > 31) return { valid: false, error: 'Dia de nascimento inválido.' };
  if (year < 1920 || year > currentYear) return { valid: false, error: 'Ano de nascimento inválido.' };

  const parsedDate = new Date(year, month - 1, day);
  if (parsedDate.getFullYear() !== year || parsedDate.getMonth() !== month - 1 || parsedDate.getDate() !== day) {
    return { valid: false, error: 'Data de nascimento inexistente no calendário.' };
  }

  const eighteenYearsAgo = new Date(now.getFullYear() - 18, now.getMonth(), now.getDate());
  if (parsedDate > eighteenYearsAgo) {
    return { valid: false, error: 'O titular da conta Asaas deve ter pelo menos 18 anos.' };
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  return { valid: true, formatted: `${year}-${pad(month)}-${pad(day)}` };
}

const initialForm = (teacher: TeacherProfile | null): PaymentAccountInput => ({
  name: teacher?.fullName || '',
  email: teacher?.email || '',
  cpfCnpj: '',
  birthDate: '',
  mobilePhone: formatPhone(teacher?.phone || ''),
  incomeValue: 0,
  address: '',
  addressNumber: '',
  province: '',
  postalCode: '',
});

function statusCopy(account: PaymentAccount) {
  const status = account.status.toUpperCase();
  if (status === 'APPROVED' || account.generalStatus?.toUpperCase() === 'APPROVED') return { label: 'Recebimento aprovado', tone: 'emerald', Icon: CheckCircle2, copy: 'Novas vendas poderão direcionar sua parte para sua carteira Asaas.' };
  if (status === 'REJECTED' || status === 'SUSPENDED') return { label: status === 'SUSPENDED' ? 'Recebimento suspenso' : 'Cadastro precisa de ajuste', tone: 'rose', Icon: AlertCircle, copy: account.rejectionReason || 'Revise os dados e regularize sua conta no Asaas.' };
  return { label: 'Aguardando aprovação', tone: 'amber', Icon: Clock3, copy: 'O Asaas ainda está analisando os dados da conta. Seu monitor pode permanecer em rascunho.' };
}

const statusToneClasses = {
  emerald: 'bg-emerald-50 text-emerald-700',
  amber: 'bg-amber-50 text-amber-700',
  rose: 'bg-rose-50 text-rose-700',
} as const;

export function TeacherPaymentAccountPanel({ teacher, onSessionExpired, onAccountChange, onAccountLoaded, isFormOpen = false, onFormOpenChange, initialAccount, variant = 'standalone' }: Props) {
  const isExtension = variant === 'extension';
  const isCompact = variant === 'compact';
  const [account, setAccount] = useState<PaymentAccount | null>(initialAccount ?? null);
  const [form, setForm] = useState<PaymentAccountInput>(() => initialForm(teacher));
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [cepLoading, setCepLoading] = useState(false);
  const [cepSuccess, setCepSuccess] = useState(false);
  const [overview, setOverview] = useState<PaymentAccountOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [overviewRetryable, setOverviewRetryable] = useState(false);

  const handleCepLookup = useCallback(async (cleanCep: string) => {
    if (cleanCep.length !== 8) return;
    setCepLoading(true);
    setCepSuccess(false);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`https://viacep.com.br/ws/${cleanCep}/json/`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (!data.erro) {
          setForm((prev) => ({
            ...prev,
            address: data.logradouro || prev.address,
            province: data.bairro || prev.province,
          }));
          setCepSuccess(true);
          setFieldErrors((prev) => {
            const next = { ...prev };
            delete next.address;
            delete next.province;
            delete next.postalCode;
            return next;
          });
        }
      }
    } catch {
      // Ignora falha de rede do ViaCEP permitindo digitação manual
    } finally {
      setCepLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isFormOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onFormOpenChange?.(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFormOpen, onFormOpenChange]);

  async function loadOverview() {
    setOverviewLoading(true);
    setOverviewError(null);
    setOverviewRetryable(false);
    try {
      setOverview(await TeacherPaymentOverviewService.get());
    } catch (reason) {
      if (reason instanceof TeacherSessionError) onSessionExpired?.();
      setOverviewError(reason instanceof Error ? reason.message : 'Não foi possível atualizar os indicadores.');
      setOverviewRetryable(isRetryablePaymentOverviewError(reason));
    } finally {
      setOverviewLoading(false);
    }
  }

  useEffect(() => {
    if (!teacher) return;
    if (initialAccount !== undefined) {
      setAccount(initialAccount);
      onAccountChange?.(initialAccount);
      void loadOverview();
      setLoading(false);
      onAccountLoaded?.();
      return;
    }
    TeacherPaymentAccountService.get()
      .then((nextAccount) => {
        setAccount(nextAccount);
        onAccountChange?.(nextAccount);
        void loadOverview();
      })
      .catch((reason) => {
        if (reason instanceof TeacherSessionError) onSessionExpired?.();
        else setError(reason instanceof Error ? reason.message : 'Não foi possível consultar sua conta.');
      })
      .finally(() => {
        setLoading(false);
        onAccountLoaded?.();
      });
  }, [teacher, initialAccount, onSessionExpired, onAccountChange, onAccountLoaded]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    const errors: Record<string, string> = {};

    const cleanCpfCnpj = form.cpfCnpj.replace(/\D/g, '');
    const isIndividualDocument = cleanCpfCnpj.length <= 11;

    if (!form.name || form.name.trim().length < 3) {
      errors.name = 'Informe seu nome completo ou razão social.';
    }

    if (!form.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) {
      errors.email = 'Informe um e-mail válido para notificações.';
    }

    if (isIndividualDocument) {
      if (!isValidCpf(cleanCpfCnpj)) {
        errors.cpfCnpj = 'CPF inválido. Verifique os números digitados.';
      }
    } else {
      if (!isValidCnpj(cleanCpfCnpj)) {
        errors.cpfCnpj = 'CNPJ inválido. Verifique os números digitados.';
      }
      if (!form.companyType) {
        errors.companyType = 'Selecione o tipo de empresa.';
      }
    }

    let formattedBirthDate: string | undefined = undefined;
    if (isIndividualDocument) {
      const birthCheck = validateBirthDate(form.birthDate || '');
      if (!birthCheck.valid) {
        errors.birthDate = birthCheck.error || 'Data de nascimento inválida.';
      } else {
        formattedBirthDate = birthCheck.formatted;
      }
    }

    const cleanPhone = form.mobilePhone.replace(/\D/g, '');
    if (cleanPhone.length < 10 || cleanPhone.length > 11) {
      errors.mobilePhone = 'Celular inválido. Digite DDD + número (10 ou 11 dígitos).';
    }

    if (!form.incomeValue || form.incomeValue <= 0) {
      errors.incomeValue = 'Informe uma renda ou faturamento mensal maior que zero.';
    }

    const cleanCep = form.postalCode.replace(/\D/g, '');
    if (cleanCep.length !== 8) {
      errors.postalCode = 'CEP deve conter exatamente 8 dígitos.';
    }

    if (!form.address || form.address.trim().length < 2) {
      errors.address = 'Informe o endereço completo (rua, avenida...).';
    }

    if (!form.addressNumber || form.addressNumber.trim().length < 1) {
      errors.addressNumber = 'Informe o número do endereço.';
    }

    if (!form.province || form.province.trim().length < 2) {
      errors.province = 'Informe o bairro.';
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setError('Por favor, revise os campos destacados em vermelho abaixo.');
      setSubmitting(false);
      return;
    }

    setFieldErrors({});

    try {
      const nextAccount = await TeacherPaymentAccountService.create({
        ...form,
        cpfCnpj: cleanCpfCnpj,
        mobilePhone: cleanPhone,
        postalCode: cleanCep,
        birthDate: formattedBirthDate,
        incomeValue: form.incomeValue,
        companyType: isIndividualDocument ? undefined : form.companyType,
        complement: form.complement?.trim() || undefined,
        site: form.site?.trim() || undefined,
      });
      setAccount(nextAccount);
      onAccountChange?.(nextAccount);
      onFormOpenChange?.(false);
    } catch (reason) {
      if (reason instanceof TeacherSessionError) {
        onSessionExpired?.();
        return;
      }
      if (reason instanceof PaymentAccountApiError) {
        setError(reason.message);
        if (reason.fieldErrors) {
          const mappedErrors: Record<string, string> = {};
          for (const [k, v] of Object.entries(reason.fieldErrors)) {
            if (Array.isArray(v) && v[0]) mappedErrors[k] = v[0];
          }
          setFieldErrors(mappedErrors);
        } else {
          const highlighted: Record<string, string> = {};
          const msg = reason.message.toLowerCase();
          if (msg.includes('cep')) highlighted.postalCode = 'Verifique o CEP';
          if (msg.includes('cpf') || msg.includes('cnpj')) highlighted.cpfCnpj = 'Verifique os dados cadastrais';
          if (msg.includes('nascimento')) highlighted.birthDate = 'Verifique a data de nascimento';
          if (msg.includes('celular') || msg.includes('telefone')) highlighted.mobilePhone = 'Verifique o celular';
          if (msg.includes('endereço')) highlighted.address = 'Verifique o endereço';
          if (Object.keys(highlighted).length > 0) setFieldErrors(highlighted);
        }
      } else {
        const errorMsg = reason instanceof Error ? reason.message : 'Não foi possível iniciar o cadastro.';
        setError(errorMsg);
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (!teacher) return null;
  if (loading) {
    return (
      <section
        aria-busy="true"
        aria-label="Consultando conta de recebimento"
        className={`glass-surface-warm shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] ${
          isCompact
            ? 'rounded-[18px] p-3.5'
            : isExtension
              ? '-mt-px mb-6 rounded-b-[22px] rounded-t-none border-t-0 p-6'
              : 'rounded-[22px] p-6'
        }`}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 shrink-0 animate-pulse rounded-xl bg-[#3E2B20]/12" />
            <div className="space-y-1.5">
              <div className="h-3 w-36 animate-pulse rounded bg-[#3E2B20]/12" />
              <div className="h-3.5 w-48 animate-pulse rounded bg-[#2C1E16]/14" />
            </div>
          </div>
          <div className="h-9 w-28 shrink-0 animate-pulse rounded-full bg-[#3E2B20]/12" />
        </div>
      </section>
    );
  }

  if (account) {
    const status = statusCopy(account);
    const StatusIcon = status.Icon;
    const dashboardUrl = getDashboardUrl(overview?.account.dashboardUrl);
    const onboardingUrl = getDashboardUrl(account.onboardingUrl);
    const statusOverview = getPaymentAccountStatusCopy(account.status);
    const metrics = overview?.metrics;
    const kpis = [
      ['Saldo disponível', metrics ? formatPaymentAmount(metrics.availableBalanceCents) : 'Indisponível'],
      ['Recebido neste mês', metrics ? formatPaymentAmount(metrics.receivedThisMonthCents) : 'Indisponível'],
      ['A receber', metrics ? formatPaymentAmount(metrics.pendingReceivablesCents) : 'Indisponível'],
      ['Transferências pendentes', metrics ? String(metrics.pendingTransfersCount) : 'Indisponível'],
    ];
    const statusHeaderClass = statusOverview.label === 'Pendente' || statusOverview.label === 'Em análise'
      ? 'bg-amber-600'
      : statusOverview.label === 'Aprovada'
        ? 'bg-emerald-700'
        : 'bg-rose-700';
    return (
      <section
        className={`glass-surface-warm overflow-hidden shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] ${
          isExtension ? '-mt-px mb-6 rounded-b-[22px] rounded-t-none border-t-0' : 'rounded-[22px]'
        }`}
      >
        <div className={`${statusHeaderClass} p-5 text-white sm:p-6`}>
          <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex gap-4">
              <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${statusToneClasses[status.tone as keyof typeof statusToneClasses]}`}>
                <StatusIcon className="h-5 w-5" />
              </div>
              <div>
                <p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-white/80">Conta de recebimento Asaas</p>
                <h2 className="mt-1 font-heading text-xl font-bold text-white">{statusOverview.label}</h2>
                <p className="mt-1 max-w-xl text-sm leading-6 text-white/90">{statusOverview.description}</p>
              </div>
            </div>
            {dashboardUrl && statusOverview.label === 'Aprovada' ? (
              <a
                href={dashboardUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F5F1E8] px-4 py-3 text-xs font-bold text-[#132E20] transition hover:bg-white"
              >
                <span>Abrir painel Asaas</span>
                <ArrowUpRight className="h-4 w-4" />
              </a>
            ) : (
              <a
                href={onboardingUrl || dashboardUrl || 'https://www.asaas.com/login'}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F5F1E8] px-4 py-3 text-xs font-bold text-[#132E20] transition hover:bg-white"
              >
                <span>Concluir ativação e enviar documentos</span>
                <ArrowUpRight className="h-4 w-4" />
              </a>
            )}
          </div>
        </div>
        {account.webhookSyncState && account.webhookSyncState !== 'ACTIVE' && (
          <div
            className={`mx-5 mt-5 flex gap-3 rounded-xl border p-4 text-sm sm:mx-6 ${
              account.webhookSyncState === 'FAILED'
                ? 'border-rose-300/80 bg-rose-50/90 text-rose-900'
                : 'border-amber-300/80 bg-amber-50/90 text-amber-950'
            }`}
            role="status"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {account.webhookSyncState === 'FAILED'
                ? 'Não foi possível ativar as notificações automáticas do Asaas. Nossa equipe precisa revisar essa configuração.'
                : 'Estamos concluindo a configuração das notificações automáticas do Asaas. A atualização continuará em segundo plano.'}
            </span>
          </div>
        )}
        <div className="grid gap-3.5 p-5 sm:grid-cols-2 sm:p-6 lg:grid-cols-4">
          {kpis.map(([label, value]) => (
            <div key={label} className="rounded-2xl border border-[#2C1E16]/10 bg-white/70 p-4">
              <span className="block text-xs font-bold text-[#7D6352]">{label}</span>
              {overviewLoading ? (
                <div className="mt-3 h-7 w-28 animate-pulse rounded bg-[#2C1E16]/10" aria-label="Carregando indicador" />
              ) : (
                <strong className="mt-2 block font-heading text-lg text-[#132E20]">{value}</strong>
              )}
            </div>
          ))}
        </div>
        <p className="px-5 pb-4 text-xs text-[#7D6352] sm:px-6">Prazo estimado: 2 dias úteis</p>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#2C1E16]/10 px-5 py-4 text-xs text-[#5A4233] sm:px-6">
          {overviewError ? (
            <span role="alert">{overviewRetryable ? 'Não foi possível atualizar os indicadores.' : overviewError}</span>
          ) : metrics ? (
            <span>Atualizado em {new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(metrics.asOf))}</span>
          ) : (
            <span>Indicadores financeiros indisponíveis no momento.</span>
          )}
          {overviewError && overviewRetryable && (
            <button type="button" onClick={() => void loadOverview()} className="font-bold text-[#2E5B37] underline cursor-pointer">
              Tentar novamente
            </button>
          )}
        </div>
      </section>
    );
  }

  const field = (
    key: keyof PaymentAccountInput,
    label: string,
    type = 'text',
    required = true,
    placeholder?: string,
    extraBadge?: React.ReactNode,
    helperText?: string,
  ) => {
    let displayValue = String(form[key] ?? '');
    if (key === 'incomeValue') {
      displayValue = form.incomeValue ? formatCurrency(form.incomeValue) : '';
    } else if (key === 'birthDate') {
      displayValue = toDisplayBirthDate(form.birthDate);
    }

    const fieldError = fieldErrors[key];

    return (
      <div className="flex flex-col">
        <div className="flex items-center justify-between text-xs font-semibold text-[#E6D9C6]">
          <label htmlFor={`input-${key}`} className="flex items-center gap-1.5 cursor-pointer">
            <span>{label}</span>
            {required ? (
              <span className="font-bold text-rose-400" title="Campo obrigatório">*</span>
            ) : (
              <span className="font-sans text-[10px] font-normal text-[#9A8472]">(opcional)</span>
            )}
          </label>
          {extraBadge}
        </div>

        <div className="relative mt-1.5">
          <input
            id={`input-${key}`}
            required={required}
            type={key === 'incomeValue' || key === 'birthDate' ? 'text' : type}
            inputMode={key === 'incomeValue' || key === 'birthDate' || key === 'postalCode' || key === 'cpfCnpj' || key === 'mobilePhone' ? 'numeric' : undefined}
            placeholder={placeholder}
            value={displayValue}
            onChange={(event) => {
              const rawVal = event.target.value;
              let val: any = rawVal;
              if (key === 'incomeValue') {
                const digits = rawVal.replace(/\D/g, '');
                val = digits ? Number(digits) / 100 : 0;
              } else if (key === 'birthDate') {
                val = formatBirthDate(rawVal);
              } else if (key === 'mobilePhone') {
                val = formatPhone(rawVal);
              } else if (key === 'cpfCnpj') {
                val = formatCpfCnpj(rawVal);
              } else if (key === 'postalCode') {
                val = formatCep(rawVal);
                const clean = rawVal.replace(/\D/g, '');
                if (clean.length === 8) {
                  void handleCepLookup(clean);
                }
              } else if (type === 'number') {
                val = Number(rawVal);
              }
              setForm((current) => ({ ...current, [key]: val }));
              if (fieldErrors[key]) {
                setFieldErrors((current) => {
                  const copy = { ...current };
                  delete copy[key];
                  return copy;
                });
              }
            }}
            className={`min-h-11 w-full rounded-xl border px-3.5 text-sm font-normal text-[#F5F1E8] outline-none transition-all placeholder:text-[#9A8472] ${
              fieldError
                ? 'border-rose-400 bg-rose-950/40 text-rose-100 focus:border-rose-300 focus:ring-2 focus:ring-rose-400/25'
                : 'border-[#4D3B2F] bg-[#1C1510] hover:border-[#6A5243] focus:border-[#6BB57F] focus:ring-2 focus:ring-[#2E5B37]/40'
            }`}
          />

          {key === 'postalCode' && (
            <div className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-1.5 text-xs text-[#9A8472]">
              {cepLoading ? (
                <span className="flex items-center gap-1 text-[11px] font-medium text-emerald-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                  Buscando CEP...
                </span>
              ) : cepSuccess ? (
                <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-300">
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  Localizado
                </span>
              ) : null}
            </div>
          )}
        </div>

        {fieldError ? (
          <p className="mt-1 flex items-center gap-1 text-[11px] font-medium text-rose-300 animate-in fade-in duration-200">
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span>{fieldError}</span>
          </p>
        ) : helperText ? (
          <p className="mt-1 text-[11px] text-[#9A8472]">{helperText}</p>
        ) : null}
      </div>
    );
  };

  const cleanDocument = form.cpfCnpj.replace(/\D/g, '');
  const isIndividual = cleanDocument.length <= 11;

  const accountForm = (
    <>
      {error && (
        <div className="mt-5 rounded-2xl border border-rose-500/40 bg-rose-950/60 p-4 text-rose-100 shadow-sm sm:p-5" role="alert">
          <div className="flex items-start gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-rose-500/20 text-rose-300">
              <AlertCircle className="h-5 w-5" />
            </div>
            <div className="flex-1">
              <h3 className="text-sm font-bold text-rose-100">Atenção ao preencher os dados cadastrais</h3>
              <p className="mt-1 text-xs leading-relaxed text-rose-200/90 sm:text-sm">{error}</p>
              <div className="mt-3 rounded-xl border border-rose-400/25 bg-[#1C1510]/80 p-3 text-xs text-[#E6D9C6]">
                <p className="mb-1.5 font-semibold text-rose-200">Dicas para aprovação imediata no Asaas:</p>
                <ul className="list-inside list-disc space-y-1 text-[#D2C2AE]">
                  <li><strong className="text-[#F5F1E8]">CPF e Data de Nascimento:</strong> Devem ser idênticos aos cadastrados na Receita Federal.</li>
                  <li><strong className="text-[#F5F1E8]">CEP e Endereço:</strong> Certifique-se de que o CEP existe e o logradouro está preenchido corretamente.</li>
                  <li><strong className="text-[#F5F1E8]">Telefone celular:</strong> Deve ser um número ativo com DDD brasileiro válido.</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      )}

      <form onSubmit={submit} className="mt-6 space-y-5">
        {/* Seção 1: Identificação */}
        <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-4 sm:p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-[#4D3B2F]/70 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300">
                <UserCheck className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#F5F1E8] sm:text-sm">
                  Identificação do Titular
                </h3>
                <p className="text-[11px] text-[#D2C2AE]">Dados cadastrais na Receita Federal</p>
              </div>
            </div>
            <span className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
              {isIndividual ? 'Pessoa Física' : 'Pessoa Jurídica'}
            </span>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              {field('name', 'Nome completo ou razão social', 'text', true, 'Nome conforme documento oficial')}
            </div>
            {field(
              'cpfCnpj',
              'CPF ou CNPJ',
              'text',
              true,
              '000.000.000-00 ou 00.000.000/0000-00',
              cleanDocument.length > 0 ? (
                <span className="text-[10px] font-semibold text-[#D2C2AE]">
                  {isIndividual ? 'CPF (11 dígitos)' : 'CNPJ (14 dígitos)'}
                </span>
              ) : null,
            )}
            {isIndividual ? (
              field('birthDate', 'Data de nascimento', 'text', true, 'DD/MM/AAAA', null, 'O titular deve ter no mínimo 18 anos')
            ) : (
              <div className="flex flex-col">
                <label htmlFor="input-companyType" className="flex items-center gap-1.5 text-xs font-semibold text-[#E6D9C6]">
                  <span>Tipo de empresa</span>
                  <span className="font-bold text-rose-400">*</span>
                </label>
                <div className="mt-1.5">
                  <select
                    id="input-companyType"
                    required
                    value={form.companyType ?? ''}
                    onChange={(event) => {
                      const val = event.target.value as PaymentAccountInput['companyType'];
                      setForm((current) => ({ ...current, companyType: val }));
                      if (fieldErrors.companyType) {
                        setFieldErrors((current) => {
                          const copy = { ...current };
                          delete copy.companyType;
                          return copy;
                        });
                      }
                    }}
                    className={`min-h-11 w-full rounded-xl border px-3.5 text-sm font-normal text-[#F5F1E8] outline-none transition-all ${
                      fieldErrors.companyType
                        ? 'border-rose-400 bg-rose-950/40 text-rose-100 focus:border-rose-300 focus:ring-2 focus:ring-rose-400/25'
                        : 'border-[#4D3B2F] bg-[#1C1510] hover:border-[#6A5243] focus:border-[#6BB57F] focus:ring-2 focus:ring-[#2E5B37]/40'
                    }`}
                  >
                    <option value="" className="bg-[#1C1510]">Selecione o formato jurídico</option>
                    <option value="MEI" className="bg-[#1C1510]">MEI (Microempreendedor Individual)</option>
                    <option value="LIMITED" className="bg-[#1C1510]">LTDA (Sociedade Limitada)</option>
                    <option value="INDIVIDUAL" className="bg-[#1C1510]">Empresário Individual</option>
                    <option value="ASSOCIATION" className="bg-[#1C1510]">Associação</option>
                  </select>
                </div>
                {fieldErrors.companyType && (
                  <p className="mt-1 flex items-center gap-1 text-[11px] font-medium text-rose-300">
                    <AlertCircle className="h-3 w-3 shrink-0" />
                    <span>{fieldErrors.companyType}</span>
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Seção 2: Contato & Financeiro */}
        <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-4 sm:p-5">
          <div className="mb-4 flex items-center justify-between border-b border-[#4D3B2F]/70 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
                <Wallet className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#F5F1E8] sm:text-sm">
                  Contato &amp; Financeiro
                </h3>
                <p className="text-[11px] text-[#D2C2AE]">Notificações da conta e volume de recebimento</p>
              </div>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {field('email', 'E-mail para repasses e avisos', 'email', true, 'seu@email.com')}
            {field('mobilePhone', 'Celular com DDD (WhatsApp)', 'tel', true, '(00) 00000-0000')}
            <div className="sm:col-span-2">
              {field(
                'incomeValue',
                'Renda ou faturamento mensal estimado',
                'text',
                true,
                'R$ 0,00',
                null,
                'Valor estimado de movimentação mensal para fins cadastrais do BACEN',
              )}
            </div>
          </div>
        </div>

        {/* Seção 3: Endereço */}
        <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-4 sm:p-5">
          <div className="mb-4 flex items-center justify-between border-b border-[#4D3B2F]/70 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300">
                <MapPin className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wide text-[#F5F1E8] sm:text-sm">
                  Endereço
                </h3>
                <p className="text-[11px] text-[#D2C2AE]">Preenchimento automático ao digitar o CEP</p>
              </div>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              {field('postalCode', 'CEP', 'text', true, '00000-000', null, 'Digite o CEP para buscar rua e bairro automaticamente')}
            </div>
            <div className="sm:col-span-2">
              {field('address', 'Endereço (Rua, Avenida, Estrada...)', 'text', true, 'Ex: Av. Paulista')}
            </div>
            {field('addressNumber', 'Número', 'text', true, '123 ou S/N')}
            {field('province', 'Bairro', 'text', true, 'Ex: Centro')}
            <div className="sm:col-span-2">
              {field('complement', 'Complemento', 'text', false, 'Apto, Bloco, Sala...')}
            </div>
          </div>
        </div>

        {/* Rodapé da modal */}
        <div className="mt-2 flex flex-col items-center justify-between gap-4 border-t border-[#3E2F25] pt-5 sm:flex-row">
          <p className="flex items-center gap-2 text-xs text-[#D2C2AE]">
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>A aprovação acontece no Asaas. Seus dados são criptografados de ponta a ponta.</span>
          </p>
          <div className="flex w-full items-center justify-end gap-3 sm:w-auto">
            <button
              type="button"
              onClick={() => onFormOpenChange?.(false)}
              className="min-h-11 rounded-xl border border-[#4D3B2F] bg-[#32261E] px-4 py-2.5 text-xs font-bold text-[#E6D9C6] transition-colors hover:bg-[#47362A] cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#2E5B37] px-6 py-3 text-xs font-bold text-white shadow-lg transition-all hover:bg-[#3A7045] disabled:cursor-wait disabled:opacity-60 sm:text-sm cursor-pointer"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              Iniciar configuração
            </button>
          </div>
        </div>
      </form>
    </>
  );

  return <>
    {isCompact ? (
      <section className="relative w-full overflow-hidden rounded-[18px] border border-amber-600/35 bg-[#FFFAF0]/80 p-3.5 text-[#2C1E16] shadow-[0_10px_24px_-12px_rgba(19,46,32,0.18)] backdrop-blur-md">
        <div className="relative z-10 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-600/35 bg-amber-500/15 text-amber-700">
              <AlertTriangle className="h-4 w-4 stroke-[2.2]" />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-extrabold uppercase tracking-[0.11em] text-amber-800">
                Pendência de ativação (Asaas)
              </p>
              <h2 className="mt-0.5 font-heading text-sm font-extrabold text-[#2C1E16]">
                Configure sua conta de recebimento
              </h2>
              <p className="mt-0.5 text-xs leading-snug text-[#5A4233]">
                Libere os repasses das suas vendas na vitrine.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onFormOpenChange?.(true)}
            className="inline-flex min-h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-amber-500 to-amber-600 px-4 py-2 text-xs font-extrabold text-white shadow-[0_8px_18px_rgba(217,119,6,0.3)] transition-all hover:from-amber-400 hover:to-amber-500 active:scale-[0.98]"
          >
            <span>Configurar</span>
            <ArrowRight className="h-3.5 w-3.5 text-white" />
          </button>
        </div>
      </section>
    ) : isExtension ? (
      <section className="relative -mt-px mb-6 w-full overflow-hidden rounded-b-[22px] rounded-t-none border-x border-b border-t border-white/15 bg-[#241B15]/92 p-5 text-[#F5F1E8] shadow-[0_18px_40px_-18px_rgba(8,22,14,0.5)] backdrop-blur-md sm:p-6">
        <div className="pointer-events-none absolute -bottom-10 -left-10 h-56 w-56 rounded-full bg-amber-500/10 blur-3xl" />

        <div className="relative z-10 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-amber-500/40 bg-amber-500/15 text-amber-400">
              <AlertTriangle className="h-5 w-5 stroke-[2.2]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
                </span>
                <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-amber-400">
                  Pendência de Ativação • Próximo passo para vender
                </p>
              </div>
              <h2 className="mt-1 font-heading text-lg font-bold text-[#F5F1E8] sm:text-xl">
                Configure sua conta de recebimento
              </h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#D2C2AE] sm:text-sm">
                Informe os dados complementares para iniciar o cadastro da sua subconta no Asaas e liberar o recebimento dos repasses das vendas.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onFormOpenChange?.(true)}
            className="inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-xl bg-amber-600 px-5 py-3 text-xs font-bold text-white shadow-md transition-all hover:bg-amber-500 active:scale-[0.98] sm:text-sm"
          >
            <CreditCard className="h-4 w-4 text-white" />
            <span>Configurar recebimento</span>
            <ArrowRight className="h-4 w-4 text-white" />
          </button>
        </div>
      </section>
    ) : (
      <section className="relative w-full overflow-hidden rounded-[22px] border border-white/15 bg-[#241B15]/92 p-5 text-[#F5F1E8] shadow-[0_18px_40px_-18px_rgba(8,22,14,0.5)] backdrop-blur-md sm:p-6">
        <div className="pointer-events-none absolute -bottom-10 -left-10 h-56 w-56 rounded-full bg-amber-500/10 blur-3xl" />
        <div className="relative z-10 flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex gap-4">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-amber-500/40 bg-amber-500/15 text-amber-400">
              <CreditCard className="h-5 w-5" />
            </div>
            <div>
              <p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-amber-300">Próximo passo para vender</p>
              <h2 className="mt-1 font-heading text-xl font-bold text-[#F5F1E8]">Configure sua conta de recebimento</h2>
              <p className="mt-1 max-w-2xl text-sm leading-6 text-[#D2C2AE]">Informe os dados complementares para iniciar o cadastro da sua subconta no Asaas.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onFormOpenChange?.(true)}
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl bg-amber-600 px-5 py-3 text-xs font-bold text-white shadow-md transition hover:bg-amber-500 cursor-pointer"
          >
            Configurar recebimento
          </button>
        </div>
      </section>
    )}
    {isFormOpen && (
      <div
        className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-[#120D0A]/75 p-3 backdrop-blur-md sm:p-6"
        role="dialog"
        aria-modal="true"
        aria-labelledby="payment-account-modal-title"
        onClick={(e) => {
          if (e.target === e.currentTarget) onFormOpenChange?.(false);
        }}
      >
        <div className="relative max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-[24px] border border-[#4D3B2F] bg-[#241B15] text-[#F5F1E8] shadow-[0_32px_72px_-16px_rgba(10,6,3,0.78)]">
          <div className="h-1.5 w-full bg-gradient-to-r from-[#2E5B37] via-[#4E9660] to-[#B7791F]" />

          <div className="p-5 sm:p-7">
            <div className="flex items-start justify-between gap-4 border-b border-[#3E2F25] pb-5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-[0.16em] text-emerald-300">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                    Configuração de recebimento
                  </span>
                  <span className="rounded-full border border-[#4D3B2F] bg-[#32261E] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#D2C2AE]">
                    Asaas
                  </span>
                </div>
                <h2 id="payment-account-modal-title" className="mt-2.5 font-heading text-xl font-bold text-[#F5F1E8] sm:text-2xl">
                  Dados complementares da conta Asaas
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[#D2C2AE] sm:text-sm">
                  Esses dados serão enviados para iniciar a análise da sua conta de recebimento.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onFormOpenChange?.(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#4D3B2F] bg-[#32261E] text-[#D2C2AE] transition hover:bg-[#47362A] hover:text-white cursor-pointer"
                aria-label="Fechar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {accountForm}
          </div>
        </div>
      </div>
    )}
  </>;
}
