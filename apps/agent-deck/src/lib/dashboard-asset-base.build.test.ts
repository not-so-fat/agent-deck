/**
 * Built-app proof that dashboard assets load under a proxy mount prefix.
 *
 * The jsdom suites render already-loaded React code, so they cannot catch
 * a boot failure: with Vite's default `/` base the production build emits
 * `/assets/...`, and a prefix-only proxy (serving just `/app/`) never
 * routes those, so the entry bundle 404s and the bootstrap nonce is never
 * exchanged. This suite reads the real `dist/index.html` (built by CI
 * before tests via turbo `test dependsOn build`, or built on demand for
 * direct local runs) and proves, without a browser:
 *
 * - the build emits no root-absolute local asset URLs and no static
 *   `<base>` (a static one would shadow the runtime injection);
 * - the single inline script runs before the first asset tag and is the
 *   mount resolver;
 * - that shipped resolver behaves exactly like `resolveDashboardMountPrefix`
 *   across a route matrix derived from `DASHBOARD_ROUTE_PATHS` — evaluated
 *   from the shipped bytes, so comment or source drift fails;
 * - every built asset reference resolves under the detected mount for
 *   mount-root, nested-route, and origin-root pages (prefix-only proxy
 *   simulation: nothing is requested at the origin root when mounted);
 * - the entry script and stylesheet referenced from the HTML exist in dist;
 * - built JS/CSS contain no root-absolute chunk or `url(/...)` references.
 *
 * Bootstrap exchange under the mount (`/app/api/...`) plus nonce removal
 * from the address bar stay covered by `dashboard-bootstrap.test.ts`; the
 * proxy-containment case below ties those URLs to the same mount pages.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  DASHBOARD_ROUTE_PATHS,
  resolveDashboardMountPrefix,
  withDashboardMountPrefix,
} from './dashboard-mount';

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const DIST_ROOT = path.join(PACKAGE_ROOT, 'dist');
const DIST_INDEX = path.join(DIST_ROOT, 'index.html');
const PROXY_ORIGIN = 'https://deck.example.test';

/** Local fallback: build the app the same way CI does (`vite build`). */
function ensureDistBuilt(): void {
  if (existsSync(DIST_INDEX)) {
    return;
  }
  const sharedEntry = path.join(REPO_ROOT, 'packages', 'shared', 'dist', 'index.js');
  if (!existsSync(sharedEntry)) {
    execFileSync(
      'node',
      [path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')],
      { cwd: path.join(REPO_ROOT, 'packages', 'shared'), stdio: 'pipe', timeout: 300_000 },
    );
  }
  execFileSync('./node_modules/.bin/vite', ['build'], {
    cwd: PACKAGE_ROOT,
    stdio: 'pipe',
    timeout: 300_000,
  });
}

function readBuiltHtml(): string {
  return readFileSync(DIST_INDEX, 'utf8');
}

/** Local `src`/`href` references from script/link/img tags (absolute URLs excluded). */
function localAssetRefs(html: string): string[] {
  const refs: string[] = [];
  const tagPattern = /<(script|link|img|source)\b[^>]*?\b(?:src|href)="([^"]+)"[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const ref = match[2]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      continue; // absolute URL (fonts, preconnect) — unaffected by the mount
    }
    refs.push(ref);
  }
  return refs;
}

/** Bodies of inline `<script>` blocks (no `src`), in document order. */
function inlineScripts(html: string): string[] {
  const bodies: string[] = [];
  const scriptPattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let match: RegExpExecArray | null;
  while ((match = scriptPattern.exec(html)) !== null) {
    bodies.push(match[1] ?? '');
  }
  return bodies;
}

/**
 * Run the shipped inline resolver with a stub DOM for one page path and
 * return the injected `<base href>`, exactly as the browser would see it
 * before parsing the later asset tags.
 */
function shippedBaseHref(inlineScript: string, pathname: string): string {
  let href: string | null = null;
  let insertedFirst = false;
  const headStub = {
    firstChild: {},
    insertBefore(node: { href: string | null }, ref: unknown) {
      href = node.href;
      insertedFirst = ref === this.firstChild;
    },
  };
  const documentStub = {
    createElement(tag: string) {
      if (tag !== 'base') {
        throw new Error(`unexpected element: ${tag}`);
      }
      return {
        href: null as string | null,
        setAttribute(key: string, value: string) {
          if (key === 'href') {
            this.href = value;
          }
        },
      };
    },
    getElementsByTagName(tag: string) {
      return tag === 'head' ? [headStub] : [];
    },
  };
  const windowStub = { location: { pathname } };
  new Function('window', 'document', inlineScript)(
    windowStub as unknown as Window,
    documentStub as unknown as Document,
  );
  expect(insertedFirst).toBe(true);
  expect(href).not.toBeNull();
  return href as string;
}

/** Route matrix: every known route at root and under mounts, plus edges. */
function pathnameMatrix(): string[] {
  const paths = new Set<string>(['/', '/app/', '/a/b/', '/unknown/', '/app', '/unknown']);
  for (const route of DASHBOARD_ROUTE_PATHS) {
    paths.add(route);
    paths.add(`${route}/`);
    paths.add(`/app${route}`);
    paths.add(`/app${route}/`);
    paths.add(`/a/b${route}`);
  }
  return [...paths];
}

let html: string;
let inline: string;

beforeAll(() => {
  ensureDistBuilt();
  html = readBuiltHtml();
  const scripts = inlineScripts(html);
  expect(
    scripts,
    'built index.html must carry exactly one inline script: the mount resolver',
  ).toHaveLength(1);
  inline = scripts[0]!;
}, 300_000);

describe('built dashboard asset URLs', () => {
  it('emits no root-absolute local asset URLs and no static <base>', () => {
    const refs = localAssetRefs(html);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith('/')).toBe(false);
    }
    // A static <base> element would shadow the runtime injection (only the
    // first <base> counts), so none may ship. Strip inline scripts first:
    // the resolver's own comments mention `<base>`.
    const markup = html.replace(
      /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g,
      '',
    );
    expect(markup).not.toMatch(/<base\b/i);
  });

  it('runs the mount resolver before the first asset tag', () => {
    const firstAsset = html.search(/\b(?:src|href)="\.\//);
    expect(firstAsset).toBeGreaterThan(-1);
    expect(html.indexOf('<script>')).toBeGreaterThan(-1);
    expect(html.indexOf('<script>')).toBeLessThan(firstAsset);
    // The inline block is the mount resolver, not an arbitrary snippet.
    expect(inline).toContain('getElementsByTagName("head")');
    expect(inline).toContain('createElement("base")');
  });

  it('ships the same route list the router matches on', () => {
    const listMatch = inline.match(/\[((?:"[^"]*")(?:\s*,\s*(?:"[^"]*"))*)\]/);
    expect(listMatch).not.toBeNull();
    const shippedRoutes = JSON.parse(`[${listMatch![1]}]`) as string[];
    expect([...shippedRoutes].sort()).toEqual([...DASHBOARD_ROUTE_PATHS].sort());
  });

  it('injects the same mount the router and API prefixing use, on every route shape', () => {
    for (const pathname of pathnameMatrix()) {
      const expected = `${resolveDashboardMountPrefix(pathname)}/`;
      expect(shippedBaseHref(inline, pathname)).toBe(expected);
    }
  });

  it('resolves every built asset under a prefix-only proxy mount', () => {
    const refs = localAssetRefs(html);
    expect(refs.length).toBeGreaterThan(0);
    // Mount root, nested dashboard route, nested mount, and the root regression.
    for (const pathname of ['/app/', '/app/deck-switch/approve', '/a/b/grants', '/', '/audit']) {
      const mount = resolveDashboardMountPrefix(pathname);
      const baseHref = shippedBaseHref(inline, pathname);
      expect(baseHref).toBe(`${mount}/`);
      const baseUrl = `${PROXY_ORIGIN}${baseHref}`;
      for (const ref of refs) {
        const resolved = new URL(ref, baseUrl);
        expect(resolved.origin).toBe(PROXY_ORIGIN);
        // A prefix-only proxy rejects anything outside the mount: the
        // pre-fix build resolved /assets/... at the origin root here.
        expect(resolved.pathname.startsWith(`${mount}/`)).toBe(true);
        if (mount) {
          expect(resolved.pathname.startsWith('/assets/')).toBe(false);
          expect(resolved.pathname).not.toBe('/icon.svg');
        }
      }
    }
  });

  it('references entry files that exist in dist', () => {
    const refs = localAssetRefs(html).filter((ref) => ref.startsWith('./'));
    const entries = refs.filter((ref) => ref.includes('/assets/'));
    expect(entries.some((ref) => ref.endsWith('.js'))).toBe(true);
    expect(entries.some((ref) => ref.endsWith('.css'))).toBe(true);
    expect(refs).toContain('./icon.svg');
    expect(existsSync(path.join(DIST_ROOT, 'icon.svg'))).toBe(true);
    for (const entry of entries) {
      expect(existsSync(path.join(DIST_ROOT, entry.slice('./'.length)))).toBe(true);
    }
  });

  it('keeps bootstrap, API, and socket URLs under the same mount', () => {
    for (const pathname of ['/app/', '/app/deck-switch/approve', '/']) {
      const mount = resolveDashboardMountPrefix(pathname);
      const bootstrap = withDashboardMountPrefix(
        '/api/dashboard-auth/bootstrap/session',
        pathname,
      );
      const socket = withDashboardMountPrefix('/api/ws/events', pathname);
      expect(bootstrap).toBe(`${mount}/api/dashboard-auth/bootstrap/session`);
      expect(socket).toBe(`${mount}/api/ws/events`);
      if (mount) {
        // The prefix-only proxy serves /app/api/...; origin-root /api/... 404s.
        expect(bootstrap.startsWith('/api/')).toBe(false);
      }
    }
  });

  it('contains no root-absolute chunk or stylesheet references in built JS/CSS', () => {
    const assetsDir = path.join(DIST_ROOT, 'assets');
    const files = readdirSync(assetsDir);
    expect(files.some((file) => file.endsWith('.js'))).toBe(true);
    expect(files.some((file) => file.endsWith('.css'))).toBe(true);
    for (const file of files) {
      const body = readFileSync(path.join(assetsDir, file), 'utf8');
      if (file.endsWith('.js')) {
        expect(body).not.toMatch(/["']\/assets\//);
      }
      if (file.endsWith('.css')) {
        expect(body).not.toMatch(/url\(\s*["']?\/(?!\/)/);
      }
    }
  });
});
