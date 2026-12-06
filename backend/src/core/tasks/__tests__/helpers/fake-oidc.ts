import { generateKeyPairSync, sign, verify } from 'node:crypto';

export type FakeOidcOptions = {
  email: string;
  aud: string;
  exp?: number;
  nowSeconds?: number;
};

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

export const FAKE_OIDC_KID = 'local-test-key';
export const fakeOidcPublicKey = publicKey;

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function signFakeOidcToken(options: FakeOidcOptions): string {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: FAKE_OIDC_KID });
  const payload = encode({
    iss: 'https://accounts.google.com',
    email: options.email,
    email_verified: true,
    aud: options.aud,
    iat: now,
    exp: options.exp ?? now + 300,
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

/** Lightweight verifier for injection into code that normally uses Google token verification. */
export async function verifyFakeOidcToken(
  token: string,
  expectedAudience: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Record<string, unknown>> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) throw new Error('Malformed JWT');
  const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as Record<string, unknown>;
  if (header.alg !== 'RS256' || header.kid !== FAKE_OIDC_KID) throw new Error('Unexpected JWT key');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const valid = verify('RSA-SHA256', Buffer.from(signingInput), publicKey, Buffer.from(encodedSignature, 'base64url'));
  if (!valid) throw new Error('Invalid JWT signature');
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Record<string, unknown>;
  if (payload.iss !== 'https://accounts.google.com') throw new Error('Invalid issuer');
  if (payload.email_verified !== true) throw new Error('Email is not verified');
  if (payload.aud !== expectedAudience) throw new Error('Invalid audience');
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) throw new Error('JWT expired');
  return payload;
}

/** Compatible with a verifier injection that resolves keys by JWT kid. */
export async function getFakeOidcPublicKey(kid: string): Promise<string> {
  if (kid !== FAKE_OIDC_KID) throw new Error(`Unknown test key: ${kid}`);
  return publicKey;
}
