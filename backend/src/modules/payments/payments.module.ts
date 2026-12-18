import { AsaasCheckoutProvider } from './infrastructure/providers/asaas/asaas-checkout.provider.js';
import { AsaasHttpClient } from './infrastructure/providers/asaas/asaas-http.client.js';
import { PaymentsClient } from './application/payments-client.js';
import { CreateCheckoutUseCase } from './application/commands/create-checkout.use-case.js';
import { PaymentCheckoutRepository } from './infrastructure/persistence/payment-checkout.repository.js';
import { PaymentsController } from './http/payments.controller.js';
import { PaymentSubscriptionRepository } from './infrastructure/persistence/payment-subscription.repository.js';
import { AsaasSubscriptionProvider } from './infrastructure/providers/asaas/asaas-subscription.provider.js';
import { PaymentSubscriptionService } from './application/services/payment-subscription.service.js';
import { PaymentSubscriptionController } from './http/payment-subscription.controller.js';
import { TeacherPayoutRepository } from './infrastructure/persistence/teacher-payout.repository.js';
import { TeacherPayoutController } from './http/teacher-payout.controller.js';
import { SponsoredSeatController } from './http/sponsored-seat.controller.js';
import { PrismaSponsoredSeatBatchRepository } from './infrastructure/persistence/sponsored-seat-batch.repository.js';
import { CreateSponsoredSeatBatchUseCase } from './application/commands/create-sponsored-seat-batch.use-case.js';
import { CreateSponsoredRenewalOrderUseCase } from './application/commands/create-sponsored-renewal-order.use-case.js';
import { PrismaSponsoredRenewalOrderRepository } from './infrastructure/persistence/sponsored-renewal-order.repository.js';
import { ClaimSponsoredSeatsUseCase } from './application/commands/claim-sponsored-seats.use-case.js';
import { PrismaSponsoredSeatClaimRepository } from './infrastructure/persistence/sponsored-seat-claim.repository.js';
import { PaymentAccountRepository } from './infrastructure/persistence/payment-account.repository.js';
import { AsaasAccountOverviewProvider } from './infrastructure/providers/asaas/asaas-account-overview.provider.js';
import { GetPaymentAccountOverviewUseCase } from './application/queries/get-payment-account-overview.use-case.js';
import { LocalPaymentAccountCredentialStore } from './infrastructure/credentials/payment-account-credential.store.js';
import { createPaymentAccountCredentialResolver } from './application/queries/get-payment-account-overview.use-case.js';
import { SponsoredSeatInvitationController } from './http/sponsored-seat-invitation.controller.js';
import { SponsoredSeatInvitationUseCase } from './application/commands/sponsored-seat-invitation.use-case.js';
import { PrismaSponsoredSeatInvitationRepository } from './infrastructure/persistence/sponsored-seat-invitation.repository.js';
import { AuthRepository } from '../../repositories/auth.repository.js';
import { EmailOutboxCipher } from '../email/outbox-crypto.js';
import { EmailOutboxRepository } from '../email/outbox.repository.js';
import { SponsoredSeatEmailIntents } from './infrastructure/persistence/sponsored-seat-email-intents.js';
import { MonitorClassRepository } from './infrastructure/persistence/monitor-class.repository.js';
import { MonitorClassController } from './http/monitor-class.controller.js';

export type PaymentsModuleConfig = {
  apiKey: string;
  baseUrl: string;
  environment: 'sandbox' | 'production';
  timeoutMs: number;
  dashboardUrl?: string;
  returnBaseUrl: string;
  frontBaseUrl?: string;
  emailEnabled?: boolean;
  emailFrom?: string;
  emailOutboxEncryptionKey?: string;
  invalidateAccess?: (studentId: string, reason: string) => Promise<void>;
  invalidateSponsoredAccess?: (studentUserId: string) => Promise<void>;
};

export function createPaymentsModule(config: PaymentsModuleConfig) {
  const httpClient = new AsaasHttpClient(config);
  const checkoutProvider = new AsaasCheckoutProvider(httpClient, config.environment);
  const paymentsClient = new PaymentsClient(checkoutProvider);
  const repository = new PaymentCheckoutRepository(config.environment);
  const createCheckout = new CreateCheckoutUseCase(repository, checkoutProvider, config.environment);
  const controller = new PaymentsController(createCheckout, config.returnBaseUrl);
  const sponsoredSeatBatchRepository = new PrismaSponsoredSeatBatchRepository();
  const createSponsoredSeatBatch = new CreateSponsoredSeatBatchUseCase(sponsoredSeatBatchRepository, checkoutProvider);
  const sponsoredSeatClaimRepository = new PrismaSponsoredSeatClaimRepository();
  const claimSponsoredSeats = new ClaimSponsoredSeatsUseCase(sponsoredSeatClaimRepository, config.invalidateSponsoredAccess);
  const subscriptionRepository = new PaymentSubscriptionRepository(config.environment);
  const subscriptionProvider = new AsaasSubscriptionProvider(httpClient);
  const subscriptionService = new PaymentSubscriptionService(subscriptionRepository, subscriptionProvider, config.invalidateAccess);
  const subscriptionController = new PaymentSubscriptionController(subscriptionRepository, subscriptionService);
  const createSponsoredRenewalOrder = new CreateSponsoredRenewalOrderUseCase(createSponsoredSeatBatch, new PrismaSponsoredRenewalOrderRepository(), checkoutProvider);
  const sponsoredSeatController = new SponsoredSeatController(createSponsoredSeatBatch, sponsoredSeatBatchRepository, subscriptionProvider, config.returnBaseUrl, claimSponsoredSeats, createSponsoredRenewalOrder);
  const monitorClassRepository = new MonitorClassRepository();
  const monitorClassController = new MonitorClassController(monitorClassRepository);
  const sponsoredSeatEmailIntents = config.emailEnabled
    ? new SponsoredSeatEmailIntents(
      new EmailOutboxRepository(new EmailOutboxCipher(config.emailOutboxEncryptionKey!), undefined, config.environment.toUpperCase() as 'SANDBOX' | 'PRODUCTION'),
      { from: config.emailFrom!, frontBaseUrl: config.frontBaseUrl ?? config.returnBaseUrl, environment: config.environment.toUpperCase() },
    )
    : undefined;
  const sponsoredSeatInvitationRepository = new PrismaSponsoredSeatInvitationRepository(sponsoredSeatEmailIntents, undefined, config.environment.toUpperCase());
  const authRepository = new AuthRepository();
  const sponsoredSeatInvitation = new SponsoredSeatInvitationUseCase(sponsoredSeatInvitationRepository, {
    async createStudent(input) {
      const result = await authRepository.signup({ ...input, role: 'student', cpf: '', whatsapp: '', docType: 'CPF' });
      if (!result.session) throw new Error('Sessão não criada após o cadastro.');
      return { userId: result.userId, email: result.email, role: 'student', session: result.session };
    },
  }, { frontBaseUrl: config.frontBaseUrl ?? config.returnBaseUrl, emailEnabled: config.emailEnabled ?? false });
  const sponsoredSeatInvitationController = new SponsoredSeatInvitationController(sponsoredSeatInvitation);
  const teacherPayoutRepository = new TeacherPayoutRepository();
  const teacherPayoutController = new TeacherPayoutController(teacherPayoutRepository);
  const credentialStore = new LocalPaymentAccountCredentialStore();
  const paymentAccountRepository = new PaymentAccountRepository(credentialStore);
  const accountOverviewProvider = new AsaasAccountOverviewProvider(httpClient, {
    environment: config.environment,
    logger: (entry) => console.log('Resposta do overview financeiro Asaas', {
      ...entry,
      environment: config.environment,
    }),
  });
  // Sem secret manager/resolver configurado, o use case falha fechado.
  const getPaymentAccountOverview = new GetPaymentAccountOverviewUseCase(paymentAccountRepository, accountOverviewProvider, {
    dashboardUrl: config.dashboardUrl ?? (config.environment === 'sandbox' ? 'https://sandbox.asaas.com/login' : 'https://www.asaas.com/login'),
    resolveCredential: createPaymentAccountCredentialResolver(paymentAccountRepository, credentialStore, config.environment),
    logger: (entry) => console.log('Diagnóstico do overview da conta', {
      ...entry,
      environment: config.environment,
    }),
  });

  return { httpClient, checkoutProvider, paymentsClient, repository, createCheckout, controller, sponsoredSeatBatchRepository, createSponsoredSeatBatch, sponsoredSeatClaimRepository, claimSponsoredSeats, sponsoredSeatController, sponsoredSeatInvitationRepository, sponsoredSeatInvitation, sponsoredSeatInvitationController, monitorClassRepository, monitorClassController, subscriptionRepository, subscriptionProvider, subscriptionService, subscriptionController, teacherPayoutRepository, teacherPayoutController, paymentAccountRepository, accountOverviewProvider, getPaymentAccountOverview };
}
