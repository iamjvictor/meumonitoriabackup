import type { FastifyInstance } from 'fastify';
import { TeacherRegistrationController } from '../controllers/teacher-registration.controller.js';
import { TeacherRegistrationService } from '../services/teacher-registration.service.js';
import { TeacherRepository } from '../repositories/teacher.repository.js';
import { AuthController } from '../controllers/auth.controller.js';
import { AuthRepository } from '../repositories/auth.repository.js';
import { AuthService } from '../services/auth.service.js';
import { authMiddleware, evictCachedSession, getRequestAccessToken } from '../middleware/auth.middleware.js';
import { sessionCookieOptions } from '../controllers/session-cookie-options.js';
import { supabaseAuth } from '../lib/supabase.js';
import { AppError } from '../core/errors/app-error.js';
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
    const accessToken = getRequestAccessToken(request);

    if (accessToken) {
      evictCachedSession(accessToken);
      // O token identifica a sessão atual. O cliente de Auth não mantém sessão própria.
      const { error } = await supabaseAuth.auth.admin.signOut(accessToken, 'local');
      if (error && error.status !== 401 && error.status !== 403 && error.status !== 404) {
        throw new AppError({
          code: 'LOGOUT_UNAVAILABLE',
          statusCode: 503,
          publicMessage: 'Não foi possível encerrar a sessão. Tente novamente.',
        });
      }
    }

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
