import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CACHE_IMMUTABLE_ONE_YEAR,
  CACHE_REVALIDATE,
  cacheControlForDashboardAsset,
  isFingerprintedDashboardAsset,
  registerDashboardStatic,
} from './dashboard-static';

describe('dashboard-static cache policy', () => {
  it('classifies Vite fingerprinted assets under /assets/', () => {
    expect(
      isFingerprintedDashboardAsset(
        path.join('/dist', 'assets', 'index-Ab12Cd34Ef.js'),
      ),
    ).toBe(true);
    expect(cacheControlForDashboardAsset('/dist/assets/index-Ab12Cd34Ef.js')).toBe(
      CACHE_IMMUTABLE_ONE_YEAR,
    );
  });

  it('does not mark unversioned assets immutable', () => {
    expect(isFingerprintedDashboardAsset('/dist/favicon.png')).toBe(false);
    expect(cacheControlForDashboardAsset('/dist/favicon.png')).toBe(CACHE_REVALIDATE);
    expect(cacheControlForDashboardAsset('/dist/assets/legacy.js')).toBe(CACHE_REVALIDATE);
  });
});

describe('registerDashboardStatic headers and compression', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
  });

  function seedUiDist(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'agent-deck-ui-'));
    mkdirSync(path.join(root, 'assets'), { recursive: true });
    writeFileSync(
      path.join(root, 'assets', 'index-a1b2c3d4e5f6.js'),
      `// fixture > compress threshold\n${'x'.repeat(5000)}\n`,
    );
    writeFileSync(path.join(root, 'assets', 'index-a1b2c3d4e5f6.css'), `${'body{'.repeat(800)}color:red}`);
    writeFileSync(path.join(root, 'favicon.png'), 'png');
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    return root;
  }

  async function start(uiDist: string) {
    const app = Fastify({ logger: false });
    await registerDashboardStatic(app, uiDist);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    servers.push(app);
    return { base: `http://127.0.0.1:${port}` };
  }

  it('compresses fingerprinted JS and CSS when Accept-Encoding allows gzip', async () => {
    const { base } = await start(seedUiDist());
    const assetPaths = [
      '/assets/index-a1b2c3d4e5f6.js',
      '/assets/index-a1b2c3d4e5f6.css',
    ] as const;

    for (const assetPath of assetPaths) {
      const gzip = await fetch(`${base}${assetPath}`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      expect(gzip.status).toBe(200);
      expect(gzip.headers.get('content-encoding')).toBe('gzip');
      expect(gzip.headers.get('cache-control')).toBe(CACHE_IMMUTABLE_ONE_YEAR);
      expect(gzip.headers.get('vary')).toMatch(/accept-encoding/i);

      const plain = await fetch(`${base}${assetPath}`, {
        headers: { 'Accept-Encoding': 'identity' },
      });
      expect(plain.status).toBe(200);
      expect(plain.headers.get('content-encoding')).toBeNull();
      expect(plain.headers.get('cache-control')).toBe(CACHE_IMMUTABLE_ONE_YEAR);
    }
  });

  it('revalidates index.html and unversioned favicon', async () => {
    const { base } = await start(seedUiDist());
    const shell = await fetch(`${base}/`, { headers: { 'Accept-Encoding': 'identity' } });
    expect(shell.status).toBe(200);
    expect(shell.headers.get('cache-control')).toBe(CACHE_REVALIDATE);

    const favicon = await fetch(`${base}/favicon.png`, {
      headers: { 'Accept-Encoding': 'identity' },
    });
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get('cache-control')).toBe(CACHE_REVALIDATE);
    expect(favicon.headers.get('cache-control')).not.toContain('immutable');
  });
});