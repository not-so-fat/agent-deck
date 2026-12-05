/**
 * Remote font loading for the dashboard. Default boot loads at most
 * {@link DEFAULT_GOOGLE_FONT_CSS_URLS.length} families; optional picker faces
 * are injected on demand via {@link ensureGoogleFontStylesheets}.
 */

/** CSS URLs loaded in index.html on every cold start (built-in typography only). */
export const DEFAULT_GOOGLE_FONT_CSS_URLS = [
  'https://fonts.googleapis.com/css2?family=Nunito+Sans:wght@300;400;600;700;800&display=swap',
] as const;

/**
 * Optional theme / picker families — not requested until
 * {@link ensureGoogleFontStylesheets} is called (e.g. when a font picker ships).
 */
export const PICKER_GOOGLE_FONT_CSS_URLS: Record<string, string> = {
  'DM Sans':
    'https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,100..1000;1,9..40,100..1000&display=swap',
  Inter:
    'https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap',
  'JetBrains Mono':
    'https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap',
};

const injectedHref = new Set<string>();

/** Idempotent: append `<link rel="stylesheet">` for each URL not already present. */
export function ensureGoogleFontStylesheets(urls: Iterable<string>): void {
  if (typeof document === 'undefined') {
    return;
  }
  const head = document.head;
  for (const href of urls) {
    if (injectedHref.has(href)) {
      continue;
    }
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) {
      injectedHref.add(href);
      continue;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    head.appendChild(link);
    injectedHref.add(href);
  }
}

/** Load one optional picker family by display name. */
export function ensurePickerGoogleFont(familyName: string): void {
  const href = PICKER_GOOGLE_FONT_CSS_URLS[familyName];
  if (href) {
    ensureGoogleFontStylesheets([href]);
  }
}

/** Count distinct `family=` entries in Google Fonts CSS URLs (for tests). */
export function countGoogleFontFamiliesInUrls(urls: readonly string[]): number {
  const families = new Set<string>();
  for (const url of urls) {
    const parsed = new URL(url);
    for (const value of parsed.searchParams.getAll('family')) {
      const name = value.split(':')[0]?.trim();
      if (name) {
        families.add(name);
      }
    }
  }
  return families.size;
}