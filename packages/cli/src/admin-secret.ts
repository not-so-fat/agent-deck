import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { resolveAgentDeckHome, type StandingAdminPresentation } from '@agent-deck/shared';

const ADMIN_SECRET_FILENAME = 'admin-secret';

export async function getAdminSecretPath(): Promise<string> {
  return path.join(resolveAgentDeckHome(), ADMIN_SECRET_FILENAME);
}

export async function ensureAdminSecret(): Promise<string> {
  const secretPath = await getAdminSecretPath();
  try {
    const existing = await fs.readFile(secretPath, 'utf8');
    const trimmed = existing.trim();
    if (trimmed.length >= 32) {
      return trimmed;
    }
  } catch {
    // create below
  }

  const secret = randomBytes(32).toString('base64url');
  await fs.mkdir(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

export async function readAdminSecret(): Promise<string | null> {
  const fromEnv = process.env.AGENT_DECK_ADMIN_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }

  try {
    const secretPath = await getAdminSecretPath();
    const value = await fs.readFile(secretPath, 'utf8');
    const trimmed = value.trim();
    return trimmed.length >= 32 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * NOT-1439: synchronous read for the stdio bridge's per-request header
 * builder. Same env-then-file precedence as {@link readAdminSecret};
 * null when no usable secret exists (the bridge then sends no proof
 * header and the server answers the uniform 401 naming the fix).
 */
export function readAdminSecretSync(): string | null {
  const fromEnv = process.env.AGENT_DECK_ADMIN_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }
  try {
    const secretPath = path.join(resolveAgentDeckHome(), ADMIN_SECRET_FILENAME);
    const trimmed = fsSync.readFileSync(secretPath, 'utf8').trim();
    return trimmed.length >= 32 ? trimmed : null;
  } catch {
    return null;
  }
}

export function hashAdminSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function verifyAdminSecret(provided: string, expected: string): boolean {
  const digest = Buffer.from(hashAdminSecret(provided), 'hex');
  const expectedDigest = Buffer.from(hashAdminSecret(expected), 'hex');
  if (digest.length !== expectedDigest.length) {
    return false;
  }
  return timingSafeEqual(digest, expectedDigest);
}

export const CLAUDE_HEADERS_HELPER_FILENAME = 'mcp-headers-helper';

export function getClaudeHeadersHelperPath(): string {
  return path.join(resolveAgentDeckHome(), CLAUDE_HEADERS_HELPER_FILENAME);
}

/**
 * NOT-1427: the Claude Code `headersHelper` executable. It reads the
 * admin secret at connect time (env override first, then the secret
 * file — the same precedence the daemon verifies with) and prints the
 * standing-admin header as JSON. The script embeds only the secret
 * file's path, never the secret value, so replacing the secret needs
 * no re-run of setup. Idempotent: an unchanged helper is left alone.
 */
export async function ensureClaudeHeadersHelper(): Promise<string> {
  const helperPath = getClaudeHeadersHelperPath();
  const secretPath = await getAdminSecretPath();
  const content = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    `const secretPath = ${JSON.stringify(secretPath)};`,
    "let secret = (process.env.AGENT_DECK_ADMIN_SECRET || '').trim();",
    'if (secret.length < 32) {',
    '  try { secret = fs.readFileSync(secretPath, \'utf8\').trim(); } catch { secret = \'\'; }',
    '}',
    "process.stdout.write(JSON.stringify({ 'x-agent-deck-standing-admin': secret }));",
    '',
  ].join('\n');
  try {
    const existing = await fs.readFile(helperPath, 'utf8');
    if (existing === content) {
      return helperPath;
    }
  } catch {
    // write below
  }
  await fs.mkdir(path.dirname(helperPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(helperPath, content, { encoding: 'utf8', mode: 0o700 });
  return helperPath;
}

/**
 * NOT-1427: the standing-admin presentation `setup`/`use` write for one
 * client and scope. Claude Code's global entry (its own ~/.claude.json)
 * uses the connect-time `headersHelper`; every other entry — including
 * the shared Claude/Muse per-folder `.mcp.json`, whose shape both
 * clients must read identically (NOT-571) — carries the literal header,
 * and its holding file is written mode 600 by the shared writers.
 * The secret is ensured (created on first setup) and never returned to
 * any logger: callers pass the presentation straight to the builders.
 */
export async function resolveStandingAdminPresentation(
  client: 'claude' | 'codex' | 'cursor' | 'muse',
  scope: 'global' | 'project',
): Promise<StandingAdminPresentation> {
  if (client === 'claude' && scope === 'global' && process.platform !== 'win32') {
    // Fresh homes have no secret file yet: ensure it exists BEFORE the
    // helper is installed/returned, or the helper would emit an empty
    // standing-admin header and the connection would not be admin.
    // (readAdminSecret honours the env override the helper also checks
    // first; ensureAdminSecret creates the file only when neither is set.)
    if (!(await readAdminSecret())) {
      await ensureAdminSecret();
    }
    await ensureClaudeHeadersHelper();
    return { kind: 'headersHelper', helperPath: getClaudeHeadersHelperPath() };
  }
  const secret = (await readAdminSecret()) ?? (await ensureAdminSecret());
  return { kind: 'literal', secret };
}
