import { refreshTokenExchanger, supabaseAuth } from '../lib/supabase.js';
import { evictCachedSession } from '../middleware/auth.middleware.js';

// Status que significam "token ja invalido/expirado": nada a revogar, logout idempotente.
const GONE = new Set([400, 401, 403, 404, 422]);
export class SessionRevocationUnavailableError extends Error {}

async function signOutLocal(accessToken: string): Promise<'revoked' | 'gone'> {
  evictCachedSession(accessToken);
  // scope local: so a sessao deste token; outras sessoes do usuario ficam intactas.
  const { error } = await supabaseAuth.auth.admin.signOut(accessToken, 'local');
  if (!error) return 'revoked';
  if (error.status !== undefined && GONE.has(error.status)) return 'gone';
  throw new SessionRevocationUnavailableError('signOut indisponivel');
}

// Nunca loga tokens. Access valido revoga direto; sem access (ou access ja expirado) o refresh
// e trocado por uma sessao nova da MESMA sessao-pai e essa e revogada (invalida o refresh antigo).
export async function revokeCurrentSession(tokens: { accessToken?: string; refreshToken?: string }) {
  if (tokens.accessToken) {
    if ((await signOutLocal(tokens.accessToken)) === 'revoked') return;
  }
  if (!tokens.refreshToken) return;

  let exchanged: Awaited<ReturnType<typeof refreshTokenExchanger.exchange>>;
  try {
    exchanged = await refreshTokenExchanger.exchange(tokens.refreshToken);
  } catch {
    throw new SessionRevocationUnavailableError('refresh indisponivel');
  }
  if (!exchanged.accessToken) {
    if (exchanged.status !== undefined && GONE.has(exchanged.status)) return;
    throw new SessionRevocationUnavailableError('refresh indisponivel');
  }
  await signOutLocal(exchanged.accessToken);
}
