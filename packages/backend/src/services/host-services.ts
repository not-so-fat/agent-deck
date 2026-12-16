import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * NOT-1114: host-local service selection.
 *
 * `<AGENT_DECK_HOME>/host-services.json` (beside `agent_deck.db`, outside the
 * Git-synced store directories) names services this host cannot reach:
 *
 * ```json
 * { "skipServices": ["<service id>", ...] }
 * ```
 *
 * A listed service stays parsed and indexed from the shared store — deck
 * membership, reindex, and export are unchanged, and its card file is never
 * rewritten because of the selection. This host only skips it at runtime:
 * no probes, re-probes, OAuth background refresh, or tool discovery, and it
 * is left out of session-facing service lists. Restart applies a change;
 * there is no hot reload. A missing file loads every service, as before.
 */

export function hostServicesPath(home: string): string {
  return path.join(home, 'host-services.json');
}

export interface HostServicesSelection {
  /** Ids from a well-formed file; empty when the file is missing or malformed. */
  skipIds: Set<string>;
  /** True when the file existed but could not be used (backend still starts). */
  malformed: boolean;
}

function parseSkipServices(raw: unknown): string[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const value = (raw as { skipServices?: unknown }).skipServices;
  if (value === undefined) {
    // NOT-1114 repair: a missing/misspelled `skipServices` key (`{}` or
    // `{"skipService": [...]}`) is malformed, not a valid empty selection —
    // warn and load every service instead of silently probing the services
    // the operator meant to skip.
    return null;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    return null;
  }
  return value as string[];
}

/**
 * Read the host-local selection once at startup. Never throws: a missing
 * file means "skip nothing"; a malformed file warns and also skips nothing.
 */
export async function loadHostServices(
  home: string,
  logger: Pick<Console, 'warn'> = console,
): Promise<HostServicesSelection> {
  const filePath = hostServicesPath(home);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { skipIds: new Set(), malformed: false };
    }
    logger.warn(
      `host-services.json at ${filePath} could not be read; loading every service:`,
      error,
    );
    return { skipIds: new Set(), malformed: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    logger.warn(
      `host-services.json at ${filePath} is not valid JSON; loading every service:`,
      error,
    );
    return { skipIds: new Set(), malformed: true };
  }

  const skipServices = parseSkipServices(parsed);
  if (skipServices === null) {
    logger.warn(
      `host-services.json at ${filePath} must be {"skipServices": ["<service id>", ...]}; loading every service`,
    );
    return { skipIds: new Set(), malformed: true };
  }

  return { skipIds: new Set(skipServices), malformed: false };
}

/** The fail-fast error for calls and discovery against a skipped service. */
export function hostSkippedErrorMessage(serviceName: string): string {
  return `Service "${serviceName}" is not loaded on this host (host-services.json)`;
}

export interface KnownSkippedService {
  id: string;
  name: string;
}

/**
 * Split the configured ids into services that exist on this host and unknown
 * ids (ignored, but worth a warning so a typo does not silently no-op).
 */
export function resolveKnownSkipped(
  skipIds: ReadonlySet<string>,
  services: ReadonlyArray<{ id: string; name: string }>,
): { known: KnownSkippedService[]; unknown: string[] } {
  const byId = new Map(services.map((service) => [service.id, service.name] as const));
  const known: KnownSkippedService[] = [];
  const unknown: string[] = [];
  for (const id of skipIds) {
    const name = byId.get(id);
    if (name === undefined) {
      unknown.push(id);
    } else {
      known.push({ id, name });
    }
  }
  return { known, unknown };
}

/** One startup line naming every skipped service (name and id). */
export function formatHostSkippedLogLine(known: KnownSkippedService[]): string {
  const names = known.map(({ id, name }) => `${name} (${id})`).join(', ');
  return `host-services.json: skipping ${known.length} service(s) on this host: ${names}`;
}
