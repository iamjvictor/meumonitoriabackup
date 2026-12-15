import { createClient } from '@supabase/supabase-js';
import { env } from '../config/env.js';

export const supabaseAuth = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
});

export const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
});

// Cliente descartavel por chamada: refreshSession guarda a sessao em memoria no cliente,
// e o supabaseAuth compartilhado nao pode misturar sessoes de usuarios diferentes.
export const refreshTokenExchanger = {
  async exchange(refreshToken: string): Promise<{ accessToken: string | null; status?: number }> {
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
    if (error) return { accessToken: null, status: error.status };
    return { accessToken: data.session?.access_token ?? null };
  },
};

/** Troca o refresh token por uma sessão nova completa (o Supabase rotaciona o refresh token a cada troca). Cliente descartável por chamada, como acima. */
export const sessionRefresher = {
  async refresh(refreshToken: string): Promise<{ accessToken: string; refreshToken: string; expiresIn: number } | null> {
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
    if (error && (!error.status || error.status === 429 || error.status >= 500)) throw Object.assign(new Error('SESSION_REFRESH_UNAVAILABLE'), { code: error.code ?? error.name ?? 'UNAVAILABLE' }); // indisponibilidade (rede, 5xx, 429) ≠ token recusado: o log distingue
    if (error || !data.session) return null;
    return { accessToken: data.session.access_token, refreshToken: data.session.refresh_token, expiresIn: data.session.expires_in };
  },
};
