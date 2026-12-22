// Spin up a throwaway Postgres (PGlite) with the real migration applied.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

export async function freshDb({ seed = true } = {}) {
  const db = new PGlite();
  await db.exec(read('test/supabase-shim.sql'));
  const dir = 'supabase/migrations';
  for (const f of readdirSync(join(root, dir)).sort()) await db.exec(read(join(dir, f)));
  if (seed) await db.exec(read('supabase/seed.sql'));
  return db;
}

// Run fn as a given database role, optionally as a signed-in user.
export async function as(db, role, userId, fn) {
  return db.transaction(async (tx) => {
    const claims = userId ? JSON.stringify({ sub: userId, role }) : '';
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims]);
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}

export async function addUser(db, email, role) {
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [email]);
  const id = rows[0].id;
  if (role) await db.query(`select public.register_staff($1, $2, $3)`, [id, role, email.split('@')[0]]);
  return id;
}
