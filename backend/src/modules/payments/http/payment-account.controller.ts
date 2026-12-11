import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { PaymentAccountAlreadyExistsError, PaymentAccountCreationInProgressError, PaymentAccountReconciliationRequiredError, StartPaymentAccountUseCase } from '../application/commands/start-payment-account.use-case.js';
import type { GetPaymentAccountUseCase } from '../application/queries/get-payment-account.use-case.js';
import { AsaasApiError } from '../infrastructure/providers/asaas/asaas-http.client.js';
import { GetPaymentAccountOverviewUseCase, PaymentAccountNotFoundError, PaymentAccountOverviewProviderError } from '../application/queries/get-payment-account-overview.use-case.js';
import { isValidBrazilianPhone, isValidDocument, isValidMoney, isValidPostalCode, digitsOnly } from '../../../models/person-data.validation.js';

export const paymentAccountBodySchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().email(),
  cpfCnpj: z.string().trim().min(11).max(18),
  birthDate: z.string().date().optional(),
  companyType: z.enum(['MEI', 'LIMITED', 'INDIVIDUAL', 'ASSOCIATION']).optional(),
  mobilePhone: z.string().trim().min(10).max(20),
  incomeValue: z.number().refine(isValidMoney, 'Informe um valor monetário positivo com até duas casas decimais.'),
  address: z.string().trim().min(2).max(160),
  addressNumber: z.string().trim().min(1).max(30),
  complement: z.string().trim().max(80).optional(),
  province: z.string().trim().min(2).max(100),
  postalCode: z.string().trim().min(8).max(12),
  site: z.string().url().optional(),
}).strict().superRefine((input, context) => {
  const documentDigits = digitsOnly(input.cpfCnpj);
  const documentType = documentDigits.length === 11 ? 'CPF' : documentDigits.length === 14 ? 'CNPJ' : undefined;
  if (!documentType || !isValidDocument(input.cpfCnpj, documentType)) {
    context.addIssue({ code: 'custom', path: ['cpfCnpj'], message: 'CPF/CNPJ inválido.' });
  }
  if (!isValidBrazilianPhone(input.mobilePhone)) {
    context.addIssue({ code: 'custom', path: ['mobilePhone'], message: 'Celular inválido.' });
  }
  if (!isValidPostalCode(input.postalCode)) {
    context.addIssue({ code: 'custom', path: ['postalCode'], message: 'CEP inválido.' });
  }
  if (input.birthDate) {
    const date = new Date(`${input.birthDate}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date > new Date()) {
      context.addIssue({ code: 'custom', path: ['birthDate'], message: 'Data de nascimento inválida.' });
    }
  }
  if (documentType === 'CPF' && input.companyType) {
    context.addIssue({ code: 'custom', path: ['companyType'], message: 'Tipo de empresa não se aplica a CPF.' });
  }
  if (documentType === 'CPF' && !input.birthDate) {
    context.addIssue({ code: 'custom', path: ['birthDate'], message: 'Data de nascimento obrigatória para CPF.' });
  }
  if (documentType === 'CNPJ' && !input.companyType) {
    context.addIssue({ code: 'custom', path: ['companyType'], message: 'Tipo de empresa obrigatório para CNPJ.' });
  }
  if (documentType === 'CNPJ' && input.birthDate) {
    context.addIssue({ code: 'custom', path: ['birthDate'], message: 'Data de nascimento não se aplica a CNPJ.' });
  }
});

export class PaymentAccountController {
  constructor(private readonly getAccount: GetPaymentAccountUseCase, private readonly startAccount: StartPaymentAccountUseCase, private readonly getOverview?: GetPaymentAccountOverviewUseCase) {}

  async overview(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    if (!['teacher', 'professor'].includes(request.user.role?.toLowerCase() ?? '')) throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Sessão de professor obrigatória.' });
    if (!this.getOverview) throw new AppError({ code: 'OVERVIEW_UNAVAILABLE', statusCode: 503, publicMessage: 'Visão financeira indisponível.' });
    const startedAt = Date.now();
    console.log('Consulta do overview da conta iniciada', {
      event: 'payments.account_overview_started', requestId: request.id, userId: request.user.id,
    });
    try {
      const data = await this.getOverview.execute(request.user.id);
      console.log('Consulta do overview da conta concluída', {
        event: 'payments.account_overview_completed', requestId: request.id, userId: request.user.id,
        status: 200, durationMs: Date.now() - startedAt, accountId: data.account.id,
      });
      return reply.send({ data });
    } catch (error) {
      const statusCode = error instanceof PaymentAccountNotFoundError ? 404 : error instanceof PaymentAccountOverviewProviderError ? 502 : 500;
      console.warn('Consulta do overview da conta falhou', {
        event: 'payments.account_overview_failed', requestId: request.id, userId: request.user.id,
        status: statusCode, durationMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      if (error instanceof PaymentAccountNotFoundError) throw new AppError({ code: 'PAYMENT_ACCOUNT_NOT_FOUND', statusCode: 404, publicMessage: 'Conta de recebimento não encontrada.' });
      if (error instanceof PaymentAccountOverviewProviderError) throw new AppError({ code: 'PAYMENT_ACCOUNT_OVERVIEW_UNAVAILABLE', statusCode: 502, publicMessage: 'Não foi possível consultar os dados financeiros.' });
      throw error;
    }
  }

  async get(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    console.log('Consulta da conta de recebimento iniciada', {
      event: 'payments.account_status_requested',
      requestId: request.id,
      userId: request.user.id,
    });
    const result = await this.getAccount.execute(request.user.id);
    console.log('Consulta da conta de recebimento concluída', {
      event: 'payments.account_status_completed',
      requestId: request.id,
      userId: request.user.id,
      hasAccount: Boolean(result?.currentPaymentAccount),
      accountId: result?.currentPaymentAccount?.id,
      status: result?.currentPaymentAccount?.status,
    });
    return reply.send({ data: result?.currentPaymentAccount ?? null });
  }

  async start(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    const parsed = paymentAccountBodySchema.safeParse(request.body);
    if (!parsed.success) {
      const details = parsed.error.flatten();
      console.warn('Validação da conta de recebimento falhou', {
        event: 'payments.account_start_validation_failed',
        requestId: request.id,
        userId: request.user.id,
        invalidFields: Object.keys(details.fieldErrors),
        issues: parsed.error.issues.map((issue) => ({ path: issue.path, code: issue.code, message: issue.message })),
      });
      const invalidFields = Object.keys(details.fieldErrors);
      throw new AppError({
        code: 'VALIDATION_ERROR',
        statusCode: 422,
        publicMessage: invalidFields.length > 0
          ? `Revise os campos: ${invalidFields.join(', ')}.`
          : 'Dados da conta de recebimento inválidos.',
        internalDetails: details,
      });
    }

    console.log('Solicitação de configuração de conta recebida', {
      event: 'payments.account_start_requested',
      requestId: request.id,
      userId: request.user.id,
      fieldsReceived: Object.keys(parsed.data),
      companyType: parsed.data.companyType ?? null,
      hasBirthDate: Boolean(parsed.data.birthDate),
      hasComplement: Boolean(parsed.data.complement),
      hasSite: Boolean(parsed.data.site),
    });

    try {
      const account = await this.startAccount.execute(request.user.id, parsed.data);
      console.log('Configuração de conta concluída', {
        event: 'payments.account_start_completed',
        requestId: request.id,
        userId: request.user.id,
        accountId: account.id,
        providerAccountId: account.providerAccountId,
        walletId: account.walletId,
        status: account.status,
        revision: account.revision,
      });
      return reply.code(201).send({ data: account });
    } catch (error) {
      console.warn('Configuração de conta falhou', {
        event: 'payments.account_start_failed',
        requestId: request.id,
        userId: request.user.id,
        errorType: error instanceof Error ? error.name : 'UnknownError',
        providerCode: error instanceof AsaasApiError ? error.responseBody?.code : undefined,
        providerStatus: error instanceof AsaasApiError ? error.status : undefined,
      });
      if (error instanceof PaymentAccountAlreadyExistsError) throw new AppError({ code: 'PAYMENT_ACCOUNT_ALREADY_EXISTS', statusCode: 409, publicMessage: 'O professor já possui uma conta de recebimento configurada.' });
      if (error instanceof PaymentAccountCreationInProgressError) throw new AppError({ code: 'PAYMENT_ACCOUNT_CREATION_IN_PROGRESS', statusCode: 409, publicMessage: 'Estamos confirmando a solicitação ao Asaas. Atualize o painel em instantes antes de tentar novamente.' });
      if (error instanceof PaymentAccountReconciliationRequiredError) throw new AppError({ code: 'PAYMENT_ACCOUNT_RECONCILIATION_REQUIRED', statusCode: 503, publicMessage: 'A solicitação está em confirmação com o Asaas. Não envie outra solicitação; nossa equipe vai revisar o vínculo.' });
      if (error instanceof Error && error.message === 'TEACHER_PROFILE_NOT_FOUND') throw new AppError({ code: 'TEACHER_PROFILE_NOT_FOUND', statusCode: 404, publicMessage: 'Conclua o perfil de professor antes de configurar o recebimento.' });
      if (error instanceof AsaasApiError && error.status === 403) {
        // 403 na criacao de subconta = limite do teste controlado/homologacao no Asaas; nao e indisponibilidade.
        console.warn('Criacao de subconta nao permitida pelo Asaas', {
          event: 'payments.account_creation_not_allowed',
          requestId: request.id,
          userId: request.user.id,
          providerStatus: error.status,
          providerCode: error.responseBody?.code,
        });
        throw new AppError({
          code: 'ASAAS_ACCOUNT_CREATION_NOT_ALLOWED',
          statusCode: 409,
          publicMessage: 'Não foi possível criar sua conta de recebimento agora. Nossa equipe foi avisada.',
        });
      }
      if (error instanceof AsaasApiError && error.status === 400) {
        const providerCode = error.responseBody?.code;
        const publicMessage = providerCode === 'invalid_object'
          ? 'O Asaas rejeitou os dados informados. Verifique o CEP, CPF/CNPJ, telefone, data de nascimento e endereço.'
          : 'O Asaas não aceitou os dados da conta. Revise o formulário e tente novamente.';
        throw new AppError({
          code: 'ASAAS_ACCOUNT_VALIDATION_ERROR',
          statusCode: 422,
          publicMessage,
          internalDetails: error.responseBody,
        });
      }
      if (error instanceof AsaasApiError) {
        throw new AppError({
          code: 'ASAAS_ACCOUNT_PROVIDER_UNAVAILABLE',
          statusCode: error.status === 429 || error.status >= 500 ? 503 : 502,
          publicMessage: 'Não foi possível concluir a configuração agora. Aguarde um pouco e confira o painel antes de tentar novamente.',
        });
      }
      throw error;
    }
  }
}
