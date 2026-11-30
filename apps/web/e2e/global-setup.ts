import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';

/**
 * Signs a fresh token for every seeded user (apps/api/scripts/dev-tokens.ts) and saves them for the tests.
 * Set E2E_TOKENS_FILE to use a file prepared elsewhere instead.
 */
export const TOKENS_FILE = process.env.E2E_TOKENS_FILE ?? path.join(__dirname, '.auth', 'tokens.json');

export default async function globalSetup() {
  if (process.env.E2E_TOKENS_FILE) return;
  const api = path.resolve(__dirname, '..', '..', 'api');
  const out = execFileSync(path.join(api, 'node_modules', '.bin', 'ts-node'), ['--transpile-only', 'scripts/dev-tokens.ts'], { cwd: api, encoding: 'utf8', env: process.env });
  mkdirSync(path.dirname(TOKENS_FILE), { recursive: true });
  writeFileSync(TOKENS_FILE, out);
}
