import { sponsoredInvitationClaimRateLimit } from '../../../config/auth-rate-limits.js';
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import type { PaymentsController } from './payments.controller.js';
import type { PaymentSubscriptionController } from './payment-subscription.controller.js';
import type { TeacherPayoutController } from './teacher-payout.controller.js';
import type { SponsoredSeatController } from './sponsored-seat.controller.js';
import type { SponsoredSeatInvitationController } from './sponsored-seat-invitation.controller.js';
import type { MonitorClassController } from './monitor-class.controller.js';

export async function paymentsRoutes(app: FastifyInstance, controller: PaymentsController, subscriptionController?: PaymentSubscriptionController, teacherPayoutController?: TeacherPayoutController, sponsoredSeatController?: SponsoredSeatController, sponsoredSeatInvitationController?: SponsoredSeatInvitationController, monitorClassController?: MonitorClassController) {
  app.post('/payments/checkout', { onRequest: authMiddleware }, controller.create.bind(controller));
  if (sponsoredSeatController) {
    app.post('/payments/teacher-sponsored-batches/quote', { onRequest: authMiddleware }, sponsoredSeatController.quote.bind(sponsoredSeatController));
    app.post('/payments/teacher-sponsored-batches', { onRequest: authMiddleware }, sponsoredSeatController.create.bind(sponsoredSeatController));
    app.post('/payments/teacher-sponsored-renewals/quote', { onRequest: authMiddleware }, sponsoredSeatController.renewalQuote.bind(sponsoredSeatController));
    app.post('/payments/teacher-sponsored-renewals', { onRequest: authMiddleware }, sponsoredSeatController.renewalCreate.bind(sponsoredSeatController));
    app.get('/teachers/me/sponsored-courses', { onRequest: authMiddleware }, sponsoredSeatController.courses.bind(sponsoredSeatController));
    app.get('/teachers/me/sponsored-batches', { onRequest: authMiddleware }, sponsoredSeatController.list.bind(sponsoredSeatController));
    app.put('/teachers/me/sponsored-batches/:batchId', { onRequest: authMiddleware }, sponsoredSeatController.update.bind(sponsoredSeatController));
    app.post('/teachers/me/sponsored-batches/:batchId/cancel', { onRequest: authMiddleware }, sponsoredSeatController.cancel.bind(sponsoredSeatController));
    app.post('/student/sponsored-seats/claim', { onRequest: authMiddleware }, sponsoredSeatController.claim.bind(sponsoredSeatController));
  }
  if (sponsoredSeatInvitationController) {
    app.post('/teachers/me/sponsored-batches/:batchId/seats/:seatId/invitation', { onRequest: authMiddleware, config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, sponsoredSeatInvitationController.issue.bind(sponsoredSeatInvitationController));
    app.get('/student/sponsored-seat-invitations/resolve', { config: { rateLimit: sponsoredInvitationClaimRateLimit } }, sponsoredSeatInvitationController.resolve.bind(sponsoredSeatInvitationController));
    app.post('/student/sponsored-seat-invitations/activate', { config: { rateLimit: sponsoredInvitationClaimRateLimit } }, sponsoredSeatInvitationController.activate.bind(sponsoredSeatInvitationController));
    app.post('/student/sponsored-seat-invitations/redeem', { onRequest: authMiddleware, config: { rateLimit: sponsoredInvitationClaimRateLimit } }, sponsoredSeatInvitationController.redeemExisting.bind(sponsoredSeatInvitationController));
  }
  if (monitorClassController) {
    app.get('/teachers/me/monitors/:monitorId/classes', { onRequest: authMiddleware }, monitorClassController.list.bind(monitorClassController));
    app.post('/teachers/me/monitors/:monitorId/classes', { onRequest: authMiddleware }, monitorClassController.create.bind(monitorClassController));
    app.patch('/teachers/me/monitors/:monitorId/classes/:classId', { onRequest: authMiddleware }, monitorClassController.update.bind(monitorClassController));
    app.delete('/teachers/me/monitors/:monitorId/classes/:classId', { onRequest: authMiddleware }, monitorClassController.archive.bind(monitorClassController));
    app.put('/teachers/me/monitors/:monitorId/classes/:classId/members', { onRequest: authMiddleware }, monitorClassController.assign.bind(monitorClassController));
    app.delete('/teachers/me/monitors/:monitorId/classes/:classId/members/:email', { onRequest: authMiddleware }, monitorClassController.remove.bind(monitorClassController));
    app.get('/teachers/me/courses/:courseId/classes', { onRequest: authMiddleware }, monitorClassController.list.bind(monitorClassController));
    app.post('/teachers/me/courses/:courseId/classes', { onRequest: authMiddleware }, monitorClassController.create.bind(monitorClassController));
    app.patch('/teachers/me/courses/:courseId/classes/:classId', { onRequest: authMiddleware }, monitorClassController.update.bind(monitorClassController));
    app.delete('/teachers/me/courses/:courseId/classes/:classId', { onRequest: authMiddleware }, monitorClassController.archive.bind(monitorClassController));
    app.put('/teachers/me/courses/:courseId/classes/:classId/members', { onRequest: authMiddleware }, monitorClassController.assign.bind(monitorClassController));
    app.delete('/teachers/me/courses/:courseId/classes/:classId/members/:email', { onRequest: authMiddleware }, monitorClassController.remove.bind(monitorClassController));
  }
  if (subscriptionController) {
    app.get('/student/subscriptions', { onRequest: authMiddleware }, subscriptionController.list.bind(subscriptionController));
    app.get('/student/subscriptions/:subscriptionId', { onRequest: authMiddleware }, subscriptionController.detail.bind(subscriptionController));
    app.get('/student/subscriptions/history', { onRequest: authMiddleware }, subscriptionController.history.bind(subscriptionController));
    app.delete('/student/subscriptions/:subscriptionId/items/:monitorId', { onRequest: authMiddleware }, subscriptionController.remove.bind(subscriptionController));
  }
  if (teacherPayoutController) {
    app.get('/teachers/me/students/subscriptions', { onRequest: authMiddleware }, teacherPayoutController.list.bind(teacherPayoutController));
    app.get('/teachers/me/payouts/summary', { onRequest: authMiddleware }, teacherPayoutController.summary.bind(teacherPayoutController));
  }
}
