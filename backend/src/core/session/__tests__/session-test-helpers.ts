/** JWT falso no formato do Supabase (assinatura irrelevante: o getUser é dublê). Só dados fictícios. */
export function fakeJwt(claims: { sub: string; sessionId?: string; authTime?: number; role?: string; iat?: number; exp?: number; amr?: unknown }) {
  const iat = claims.iat ?? Math.floor(Date.now() / 1000);
  const payload = {
    sub: claims.sub,
    ...(claims.sessionId ? { session_id: claims.sessionId } : {}),
    amr: claims.amr ?? (claims.authTime ? [{ method: 'password', timestamp: claims.authTime }] : undefined),
    app_metadata: claims.role ? { role: claims.role } : {},
    iat, exp: claims.exp ?? iat + 3600, aud: 'authenticated', role: 'authenticated',
  };
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.assinatura-falsa`;
}

export function decodeFakeJwt(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string; session_id?: string; app_metadata?: { role?: string } };
}

/** Redis em memória que entende os scripts Lua do guard (testes unitários; a integração usa Redis real). `replaced` = hash dos sids derrubados. */
export class FakeSessionRedis {
  store = new Map<string, string>();
  replaced = new Map<string, Map<string, string>>();
  locks = new Map<string, string>();
  calls = 0;
  failWith: Error | null = null;
  async eval(script: string, numKeys: number, ...rest: (string | number)[]) {
    this.calls += 1;
    if (this.failWith) throw this.failWith;
    const [key, replacedKey] = rest.slice(0, numKeys).map(String) as [string, string | undefined];
    const args = rest.slice(numKeys);
    const current = this.store.get(key);
    const stored = current ? (JSON.parse(current) as { sid: string; at: number }) : null;
    if (script.includes("'NX'")) {
      if (this.locks.has(key)) return 0;
      this.locks.set(key, String(args[0])); return 1;
    }
    if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
      if (this.locks.get(key) === String(args[0])) { this.locks.delete(key); return 1; }
      return 0;
    }
    if (script.includes("'HEXISTS'")) {
      const tomb = this.replaced.get(replacedKey!);
      if (tomb?.has(String(args[0]))) return 'tombstone';
      if (!tomb) return '';
      return stored && stored.sid !== args[0] && Number(args[1]) < stored.at ? 'older' : '';
    }
    if (script.includes("'DEL'")) {
      if (stored?.sid === args[0]) { this.store.delete(key); return 1; }
      return 0;
    }
    if (!script.includes('cjson.encode')) return stored?.sid ?? '';
    const value = JSON.stringify({ sid: String(args[0]), at: Number(args[1]) });
    if (!stored) { this.store.set(key, value); return ['registered', '']; }
    if (stored.sid === args[0]) return ['active', ''];
    if (Number(args[1]) > stored.at || (args[4] === '1' && Number(args[1]) === stored.at)) {
      this.store.set(key, value);
      const tomb = this.replaced.get(replacedKey!) ?? new Map<string, string>();
      tomb.set(stored.sid, String(stored.at)); this.replaced.set(replacedKey!, tomb);
      return ['replaced_previous', stored.sid];
    }
    return ['rejected', stored.sid];
  }
}
