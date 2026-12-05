import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  countGoogleFontFamiliesInUrls,
  DEFAULT_GOOGLE_FONT_CSS_URLS,
  ensureGoogleFontStylesheets,
  PICKER_GOOGLE_FONT_CSS_URLS,
} from './google-fonts';

const INDEX_HTML = path.resolve(__dirname, '../../index.html');

function googleStylesheetHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const tagPattern = /<link\b[^>]*>/gi;
  let tag: RegExpExecArray | null;
  while ((tag = tagPattern.exec(html)) !== null) {
    const chunk = tag[0]!;
    if (!/\brel=["']stylesheet["']/i.test(chunk)) {
      continue;
    }
    const hrefMatch = chunk.match(/\bhref=["']([^"']+)["']/i);
    const href = hrefMatch?.[1];
    if (href?.includes('fonts.googleapis.com')) {
      hrefs.push(href);
    }
  }
  return hrefs;
}

describe('dashboard Google Fonts (NOT-765)', () => {
  it('loads at most three families on default boot', () => {
    expect(countGoogleFontFamiliesInUrls([...DEFAULT_GOOGLE_FONT_CSS_URLS])).toBeLessThanOrEqual(3);
    const hrefs = googleStylesheetHrefs(readFileSync(INDEX_HTML, 'utf8'));
    expect(countGoogleFontFamiliesInUrls(hrefs)).toBeLessThanOrEqual(3);
    expect(hrefs).toEqual([...DEFAULT_GOOGLE_FONT_CSS_URLS]);
  });

  it('does not pull picker families until ensureGoogleFontStylesheets runs', () => {
    document.head.innerHTML = '';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = DEFAULT_GOOGLE_FONT_CSS_URLS[0];
    document.head.appendChild(link);

    ensureGoogleFontStylesheets(Object.values(PICKER_GOOGLE_FONT_CSS_URLS).slice(0, 1));
    const googleLinks = [...document.querySelectorAll('link[rel="stylesheet"]')]
      .map((el) => el.getAttribute('href') ?? '')
      .filter((href) => href.includes('fonts.googleapis.com'));
    expect(googleLinks.length).toBe(2);
    expect(googleLinks[0]).toBe(DEFAULT_GOOGLE_FONT_CSS_URLS[0]);
  });
});