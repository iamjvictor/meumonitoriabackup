import { createHmac, randomBytes } from 'node:crypto';

/**
 * Privacidade do ranking: o ranking é visto por TODOS os alunos do monitor. Nele não vão e-mail nem o id real do aluno; o nome sai abreviado.
 * - nome exibido: primeiro nome + inicial do sobrenome ("Maria S."); nome único fica como está;
 * - id opaco: HMAC(segredo do processo, monitor|período|aluno) — estável dentro do mesmo ranking (serve de chave de lista), não reversível e
 *   diferente entre rankings/reinícios, então não permite ligar o participante a outro lugar nem descobrir o studentId;
 * - contas de teste (seed @exemplo.test no banco compartilhado) ficam de fora por regra explícita: domínios em TEST_ACCOUNT_EMAIL_DOMAINS.
 */
const idSecret = randomBytes(32);

export function displayName(fullName: string | null | undefined): string | null {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0]!;
  const surname = parts.slice(1).find((part) => /\p{L}/u.test(part) && !/^(?:d[aeo]s?|e)$/iu.test(part));
  const initial = surname ? Array.from(surname.replace(/^[^\p{L}]+/u, ''))[0] : undefined;
  return initial ? `${first} ${initial.toLocaleUpperCase('pt-BR')}.` : first;
}

export function opaqueParticipantId(scope: string, studentId: string): string {
  return createHmac('sha256', idSecret).update(`${scope}|${studentId}`).digest('hex').slice(0, 16);
}

export function parseTestAccountDomains(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((domain) => domain.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
}

export function isTestAccountEmail(email: string | null | undefined, domains: string[]): boolean {
  if (!email || domains.length === 0) return false;
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  return domains.includes(domain);
}
