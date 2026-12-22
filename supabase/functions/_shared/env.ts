// Read configuration from the environment (Deno in production, Node in tests).
export type Env = (name: string) => string | undefined;

export const processEnv: Env = (name) => {
  const g = globalThis as any;
  if (g.Deno?.env) return g.Deno.env.get(name);
  return g.process?.env?.[name];
};

// The server key: Supabase's legacy service_role key if the project has one,
// otherwise the default entry of its newer secret keys (SUPABASE_SECRET_KEYS).
export function serviceKey(env: Env): string {
  const legacy = env('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  const keys = env('SUPABASE_SECRET_KEYS');
  if (keys) {
    const parsed = JSON.parse(keys);
    const key = parsed.default ?? Object.values(parsed)[0];
    if (typeof key === 'string' && key) return key;
  }
  throw new Error('missing setting SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SECRET_KEYS');
}

// Headers for the Supabase APIs. Legacy keys are JWTs and also go in
// Authorization; the newer sb_secret_ keys go in apikey only.
export function serviceHeaders(key: string): Record<string, string> {
  return key.startsWith('eyJ') ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
}

export function required(env: Env, name: string): string {
  const v = env(name);
  if (!v) throw new Error(`missing setting ${name}`);
  return v;
}
