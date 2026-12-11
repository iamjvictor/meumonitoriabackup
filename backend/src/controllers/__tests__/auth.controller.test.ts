import assert from 'node:assert/strict';
import test from 'node:test';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthController } from '../auth.controller.js';
import type { AuthService } from '../../services/auth.service.js';
import { AuthRepositoryError } from '../../repositories/auth.repository.js';
import { AppError } from '../../core/errors/app-error.js';

test('o cadastro de aluno responde sem expor tokens de sessão', async () => {
  const service = {
    async signup() {
      return {
        userId: 'a2de6e63-b632-4f2f-a4b5-93547719ef41',
        email: 'aluno@example.com',
        role: 'student' as const,
        emailConfirmationRequired: false,
        session: {
          accessToken: 'access-token',
          refreshToken: 'refresh-token',
          expiresIn: 3600,
        },
      };
    },
  } as unknown as AuthService;
  const controller = new AuthController(service);
  const cookies: Array<{ name: string; value: string }> = [];
  let statusCode: number | undefined;
  let responseBody: unknown;
  const reply = {
    setCookie(name: string, value: string) {
      cookies.push({ name, value });
      return this;
    },
    code(status: number) {
      statusCode = status;
      return this;
    },
    send(body: unknown) {
      responseBody = body;
      return this;
    },
  } as unknown as FastifyReply;

  await controller.signup({
    id: 'request-1',
    method: 'POST',
    url: '/api/v1/auth/signup',
    headers: { 'content-type': 'application/json' },
    body: {
      email: 'aluno@example.com',
      password: 'Senha-teste-123',
      name: 'Aluno de teste',
      role: 'student',
    },
  } as unknown as FastifyRequest, reply);

  assert.equal(statusCode, 201);
  assert.deepEqual(responseBody, {
    data: {
      userId: 'a2de6e63-b632-4f2f-a4b5-93547719ef41',
      email: 'aluno@example.com',
      role: 'student',
      emailConfirmationRequired: false,
    },
  });
  assert.deepEqual(cookies.map((cookie) => cookie.name), ['mm_access_token', 'mm_refresh_token']);
});

test('identifica e-mail já cadastrado com código específico para o cliente', async () => {
  const service = {
    async signup() {
      throw new AuthRepositoryError('User already registered');
    },
  } as unknown as AuthService;
  const controller = new AuthController(service);
  const request = {
    id: 'request-duplicate-email',
    method: 'POST',
    url: '/api/v1/auth/signup',
    headers: { 'content-type': 'application/json' },
    body: {
      email: 'teacher@example.com',
      password: 'Secret123!',
      name: 'Teacher Test',
      role: 'teacher',
      docType: 'CPF',
      documentNumber: '529.982.247-25',
      phone: '11999998888',
    },
  } as unknown as FastifyRequest;
  const reply = {
    code() { return this; },
    send() { return this; },
  } as unknown as FastifyReply;

  await assert.rejects(
    () => controller.signup(request, reply),
    (error: unknown) => error instanceof AppError && error.code === 'EMAIL_ALREADY_REGISTERED' && error.statusCode === 409,
  );
});

test('mantém falhas desconhecidas do provedor como indisponibilidade geral', async () => {
  const service = {
    async signup() {
      throw new AuthRepositoryError('Temporary upstream failure');
    },
  } as unknown as AuthService;
  const controller = new AuthController(service);
  const request = {
    id: 'request-provider-failure',
    method: 'POST',
    url: '/api/v1/auth/signup',
    headers: { 'content-type': 'application/json' },
    body: { email: 'teacher@example.com', password: 'Secret123!', name: 'Teacher Test', role: 'student' },
  } as unknown as FastifyRequest;
  const reply = {
    code() { return this; },
    send() { return this; },
  } as unknown as FastifyReply;

  await assert.rejects(
    () => controller.signup(request, reply),
    (error: unknown) => error instanceof AppError && error.code === 'SIGNUP_UNAVAILABLE' && error.statusCode === 409,
  );
});

test('o cadastro de professor devolve o accessToken no corpo (como o login) para o onboarding em register/teacher', async () => {
  const service = {
    async signup() {
      return {
        userId: '5b0b7f66-1f0e-4a39-9d2a-4f6f9a7d0c11', email: 'prof@example.invalid', role: 'teacher' as const, emailConfirmationRequired: false,
        session: { accessToken: 'access-token-prof', refreshToken: 'refresh-token-prof', expiresIn: 3600 },
      };
    },
  } as unknown as AuthService;
  const controller = new AuthController(service);
  let responseBody: any;
  const reply = {
    setCookie() { return this; }, code() { return this; },
    send(body: unknown) { responseBody = body; return this; },
  } as unknown as FastifyReply;
  await controller.signup({
    id: 'request-2', method: 'POST', url: '/api/v1/auth/signup', headers: { 'content-type': 'application/json' },
    body: { email: 'prof@example.invalid', password: 'Senha-teste-123', name: 'Professor de teste', role: 'teacher', cpf: '11144477735', whatsapp: '11987654321' },
  } as unknown as FastifyRequest, reply);
  assert.equal(responseBody.data.accessToken, 'access-token-prof');
  assert.equal('refreshToken' in responseBody.data, false);
  assert.equal('session' in responseBody.data, false);
});
