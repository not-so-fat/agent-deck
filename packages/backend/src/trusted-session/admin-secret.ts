import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { resolveAgentDeckHome } from '@agent-deck/shared';

const ADMIN_SECRET_FILENAME = 'admin-secret';
const ADMIN_SECRET_ENV = 'AGENT_DECK_ADMIN_SECRET';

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

/**
 * NOT-1440: modification-time cache for the admin-secret file. The secret
 * is verified on every MCP follow-up request, so re-reading the file each
 * time would be wasteful; a stat per read is enough to notice a replaced
 * file (identity is path + mtime + ctime + size + inode, so an atomic
 * rename replacement always misses). The cached value may be null (file
 * present but unusable); a missing file is never cached.
 */
type AdminSecretFileCache = {
  path: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  value: string | null;
};

let adminSecretFileCache: AdminSecretFileCache | null = null;

function usableSecret(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length >= 32 ? trimmed : null;
}

function cacheHit(
  secretPath: string,
  stat: fsSync.Stats,
): string | null | undefined {
  const cache = adminSecretFileCache;
  if (
    cache &&
    cache.path === secretPath &&
    cache.mtimeMs === stat.mtimeMs &&
    cache.ctimeMs === stat.ctimeMs &&
    cache.size === stat.size &&
    cache.ino === stat.ino
  ) {
    return cache.value;
  }
  return undefined;
}

function cacheStore(
  secretPath: string,
  stat: fsSync.Stats,
  value: string | null,
): void {
  adminSecretFileCache = {
    path: secretPath,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    value,
  };
}

export async function readAdminSecretFromEnvOrFile(): Promise<string | null> {
  const fromEnv = process.env[ADMIN_SECRET_ENV]?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }

  try {
    const secretPath = await getAdminSecretPath();
    const stat = await fs.stat(secretPath);
    const cached = cacheHit(secretPath, stat);
    if (cached !== undefined) {
      return cached;
    }
    const value = usableSecret(await fs.readFile(secretPath, 'utf8'));
    cacheStore(secretPath, stat, value);
    return value;
  } catch {
    return null;
  }
}

/**
 * NOT-1427: synchronous read for the daemon's per-folder entry writer
 * (a sync call site). Same env-then-file precedence as the async read;
 * null when no usable secret exists (the writer then keeps the
 * headerless shape instead of inventing a secret).
 */
export function readAdminSecretSync(): string | null {
  const fromEnv = process.env[ADMIN_SECRET_ENV]?.trim();
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }
  try {
    const secretPath = path.join(resolveAgentDeckHome(), ADMIN_SECRET_FILENAME);
    const stat = fsSync.statSync(secretPath);
    const cached = cacheHit(secretPath, stat);
    if (cached !== undefined) {
      return cached;
    }
    const value = usableSecret(fsSync.readFileSync(secretPath, 'utf8'));
    cacheStore(secretPath, stat, value);
    return value;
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
