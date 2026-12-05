import type { FastifyInstance } from 'fastify';
import compress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import path from 'node:path';

/** Vite `assets/[name]-[hash][ext]` output under `/assets/`. */
const FINGERPRINTED_ASSET_PATH =
  /(?:^|[\\/])assets[\\/][^\\/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;

export const CACHE_IMMUTABLE_ONE_YEAR = 'public, max-age=31536000, immutable';
export const CACHE_REVALIDATE = 'no-cache';

export function isFingerprintedDashboardAsset(filePath: string): boolean {
  return FINGERPRINTED_ASSET_PATH.test(filePath.replace(/\\/g, '/'));
}

export function cacheControlForDashboardAsset(filePath: string): string {
  return isFingerprintedDashboardAsset(filePath)
    ? CACHE_IMMUTABLE_ONE_YEAR
    : CACHE_REVALIDATE;
}

function dashboardStaticSetHeaders(
  reply: { header: (name: string, value: string) => void },
  filePath: string,
): void {
  reply.header('Cache-Control', cacheControlForDashboardAsset(filePath));
}

const INDEX_HTML_SEND_OPTS = {
  cacheControl: false as const,
  maxAge: 0,
  immutable: false,
};

/**
 * Serves the built dashboard with negotiated compression and cache policy:
 * fingerprinted `/assets/*` → immutable one-year; shell and unversioned files → revalidate.
 */
export async function registerDashboardStatic(
  fastify: FastifyInstance,
  uiDist: string,
): Promise<void> {
  const root = path.resolve(uiDist);

  await fastify.register(compress, {
    encodings: ['gzip', 'deflate'],
    threshold: 256,
  });

  await fastify.register(fastifyStatic, {
    root,
    prefix: '/',
    cacheControl: false,
    setHeaders: dashboardStaticSetHeaders,
  });

  fastify.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.status(404).send({ success: false, error: 'Not found' });
    }
    reply.header('Cache-Control', CACHE_REVALIDATE);
    return reply.sendFile('index.html', root, INDEX_HTML_SEND_OPTS);
  });
}