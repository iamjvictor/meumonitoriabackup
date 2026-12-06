import { OAuth2Client } from 'google-auth-library';

export type OidcClaims = { email?: string; email_verified?: boolean; aud?: string; iss?: string };
export type OidcTokenVerifier = (token: string, audience: string) => Promise<OidcClaims>;

export class TaskAuthError extends Error {
  constructor(readonly statusCode: 401 | 403, readonly reason: string) { super(reason); this.name = 'TaskAuthError'; }
}

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export function createGoogleOidcVerifier(client = new OAuth2Client()): OidcTokenVerifier {
  return async (token, audience) => {
    const ticket = await client.verifyIdToken({ idToken: token, audience });
    return (ticket.getPayload() ?? {}) as OidcClaims;
  };
}

/** R4 — 401: sem token/assinatura/audience inválidos; 403: token válido de outra conta. */
export async function authenticateCloudTask(authorization: string | undefined, audience: string, invokerServiceAccount: string, verify: OidcTokenVerifier): Promise<OidcClaims> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
  if (!match) throw new TaskAuthError(401, 'missing_token');
  let claims: OidcClaims;
  try {
    claims = await verify(match[1]!, audience);
  } catch {
    throw new TaskAuthError(401, 'invalid_token');
  }
  if (!claims.iss || !GOOGLE_ISSUERS.has(claims.iss)) throw new TaskAuthError(401, 'invalid_issuer');
  if (claims.aud !== audience) throw new TaskAuthError(401, 'invalid_audience');
  if (!claims.email_verified || claims.email?.toLowerCase() !== invokerServiceAccount.toLowerCase()) throw new TaskAuthError(403, 'forbidden_service_account');
  return claims;
}
