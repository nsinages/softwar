#!/usr/bin/env node
// Apply ONE new migration file to the Supabase project. Unlike db:setup it does not change the
// database password, so the live website keeps running.
//   npm run db:migrate -- 20261228000000_customer_ids_admin.sql
// Uses SUPABASE_ADMIN_URL from .env. All or nothing: an error leaves the database as it was.
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { SUPABASE_ROOT_CA_2021 } from '../api/_lib/supabaseCa.js';
import { loadEnvFile, ENV_FILE } from './lib/env.mjs';

loadEnvFile();
const name = path.basename(process.argv[2] || '');
const file = path.join('supabase/migrations', name);
if (!name.endsWith('.sql') || !fs.existsSync(file)) {
  console.error('Usage: npm run db:migrate -- <file name in supabase/migrations>');
  process.exit(1);
}
if (!process.env.SUPABASE_ADMIN_URL) {
  console.error(`SUPABASE_ADMIN_URL is not set in ${ENV_FILE}`);
  process.exit(1);
}
const sql = postgres(process.env.SUPABASE_ADMIN_URL, {
  ssl: { ca: process.env.DATABASE_CA_CERT || SUPABASE_ROOT_CA_2021, rejectUnauthorized: true }, max: 1, prepare: false, connect_timeout: 15, onnotice: () => {},
});
try {
  // the file has its own begin/commit; run it inside our transaction instead
  const text = fs.readFileSync(file, 'utf8').replace(/^\s*(begin|commit);\s*$/gim, '');
  await sql.begin((t) => t.unsafe(text));
  console.log(`Applied ${name}. Check it with: npm run db:verify`);
} catch (err) {
  console.error('Migration failed, nothing was changed:', err.code || '', err.message);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
