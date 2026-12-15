import type { FastifyInstance } from 'fastify';
import { TeacherRegistrationController } from '../controllers/teacher-registration.controller.js';
import { TeacherRegistrationService } from '../services/teacher-registration.service.js';
import { TeacherRepository } from '../repositories/teacher.repository.js';
import { AuthController } from '../controllers/auth.controller.js';
import { AuthRepository } from '../repositories/auth.repository.js';
import { AuthService } from '../services/auth.service.js';
import { authMiddleware, getRequestAccessToken } from '../middleware/auth.middleware.js';
import { sessionCookieOptions } from '../controllers/session-cookie-options.js';
import { invalidateRefreshSessionCache } from '../middleware/session-refresh.hook.js';
import { revokeCurrentSession, SessionRevocationUnavailableError } from '../services/session-revocation.service.js';
import { AppError } from '../core/errors/app-error.js';
import { studentSessionGuard } from '../core/session/student-active-session.js';
import { LoginController } from '../controllers/login.controller.js';
import { LoginRepository } from '../repositories/login.repository.js';
import { LoginService } from '../services/login.service.js';
import { createLoginIpCeilingHook, loginRateLimit, signupRateLimit } from '../config/auth-rate-limits.js';

export async function authRoutes(app: FastifyInstance) {
  const controller = new TeacherRegistrationController(
    new TeacherRegistrationService(new TeacherRepository()),
  );
  const authController = new AuthController(new AuthService(new AuthRepository()));
  const loginController = new LoginController(new LoginService(new LoginRepository()));

  app.post('/signup', { config: { rateLimit: signupRateLimit } }, authController.signup.bind(authController));
  app.post('/login', { preHandler: createLoginIpCeilingHook(app), config: { rateLimit: loginRateLimit } }, loginController.handle.bind(loginController));
  app.post('/logout', async (request, reply) => {
    await studentSessionGuard()?.clear(getRequestAccessToken(request)); // R7: apaga a sessão ativa só se for esta
    try {
      await revokeCurrentSession({
        accessToken: getRequestAccessToken(request),
        refreshToken: request.cookies.mm_refresh_token,
      });
    } catch (error) {
      if (!(error instanceof SessionRevocationUnavailableError)) throw error;
      throw new AppError({
        code: 'LOGOUT_UNAVAILABLE',
        statusCode: 503,
        publicMessage: 'Não foi possível encerrar a sessão. Tente novamente.',
      });
    }

    invalidateRefreshSessionCache(request.cookies.mm_refresh_token); // esquece a troca em cache: o token antigo não pode reabrir a sessão encerrada
    const cookieOptions = { ...sessionCookieOptions(request), httpOnly: true };
    reply.clearCookie('mm_access_token', cookieOptions);
    reply.clearCookie('mm_refresh_token', cookieOptions);
    return reply.code(204).send();
  });
  app.post('/register/teacher', {
    onRequest: authMiddleware,
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
  }, controller.handle.bind(controller));
}
