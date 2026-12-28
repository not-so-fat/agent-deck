import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import {
  generateId,
  generateShortId,
  type Playbook,
  type PlaybookPatch,
  type PlaybookVersion,
} from '@agent-deck/shared';
import type { DatabaseManager } from '../models/database';
import type { PlaybookManager } from './playbook-manager';

/**
 * Agent Skills (`SKILL.md`) import/export for Deck playbooks.
 *
 * Portable layer vs. internal store: the file store keeps its OWN frontmatter
 * format (`store/playbook-codec.ts`: id/title/triggers/deps/timestamps). This
 * module speaks the published Agent Skills format instead — only `name` and
 * `description` frontmatter (https://agentskills.io/specification) — so one
 * exported folder loads unchanged in Claude Code and Codex. Deck-only data
 * that must survive a round-trip (exact ordered triggers, version history,
 * open patch proposals) travels in a trailing HTML-comment state block. The
 * block is base64url JSON, i.e. machine data, never instructions: pending
 * proposals are encoded, never rendered into the active body, and the block
 * is stripped on import so the recovered body is byte-identical.
 *
 * Reuse: this is the single importer Tack should depend on
 * (`@agent-deck/backend/playbooks/skill-interop`); do not copy it elsewhere.
 */

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillParseError';
  }
}

export type DeckSkillVersion = {
  id: string;
  title: string;
  body: string;
  triggers: string[];
  patchId: string | null;
  actor: PlaybookVersion['actor'];
  createdAt: string;
};

export type DeckSkillPatch = {
  id: string;
  kind: PlaybookPatch['kind'];
  opsJson: string;
  rationale: string;
  source: PlaybookPatch['source'];
  sourceRef: string | null;
  evidenceJson: string | null;
  conflictsJson: string | null;
  createdAt: string;
  /** Version snapshot the patch was open against when exported. */
  baseVersionId: string | null;
};

export type DeckSkillState = {
  v: 1;
  playbookId: string;
  title: string;
  triggers: string[];
  exec?: string;
  skill?: string;
  currentVersionId: string | null;
  versions: DeckSkillVersion[];
  patches: DeckSkillPatch[];
};

export type ParsedSkillMarkdown = {
  name: string;
  /** Parent folder the skill was found in (== name for a valid skill). */
  folderName: string;
  title: string;
  description: string;
  /** Exact triggers from Deck state when present, else `[description-derived]`. */
  triggers: string[];
  body: string;
  frontmatter: Record<string, unknown>;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
  exec?: string;
  skill?: string;
  deckState: DeckSkillState | null;
  sourcePath?: string;
};

export type SkillExport = {
  folderName: string;
  name: string;
  title: string;
  description: string;
  triggers: string[];
  frontmatter: { name: string; description: string };
  markdown: string;
  state: DeckSkillState;
};

export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const SKILL_COMPATIBILITY_MAX_LENGTH = 500;
export const AGENT_SKILL_FIELDS = [
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
] as const;

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STATE_MARKER_RE = /<!-- agent-deck:skill-state:v1:([A-Za-z0-9_-]+) -->/;
const STATE_AT_END_RE = /\n<!-- agent-deck:skill-state:v1:([A-Za-z0-9_-]+) -->\n?$/;
const STATE_AT_END_BARE_RE = /<!-- agent-deck:skill-state:v1:([A-Za-z0-9_-]+) -->\n?$/;
const MAX_TRIGGER_LENGTH = 80;

export function isValidSkillName(name: string): boolean {
  return name.length >= 1 && name.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_RE.test(name);
}

/** Slugify any string into a spec-valid skill name (`pb_hiring_inbox` → `hiring-inbox`). */
export function slugifySkillName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, SKILL_NAME_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug || 'playbook';
}

export function skillNameFromPlaybook(playbook: Pick<Playbook, 'id' | 'title'>): string {
  const fromId = playbook.id.startsWith('pb_') ? playbook.id.slice(3) : playbook.id;
  const slug = slugifySkillName(fromId.replace(/_/g, '-'));
  return slug !== 'playbook' ? slug : slugifySkillName(playbook.title);
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function truncateToLength(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * One-line, spec-bounded description built from the title + triggers.
 * Triggers are reflected verbatim while they fit in 1024 chars; when a long
 * list does not fit, the leading triggers are kept and the remainder is
 * summarised — exact triggers always survive in the Deck state block, so
 * nothing is lost. An empty trigger list falls back to a title-based
 * "use when" sentence so the description is always nonempty.
 */
export function descriptionFromTriggers(title: string, triggers: string[]): string {
  const cleanTitle = collapseWhitespace(title) || 'Playbook';
  const seen = new Set<string>();
  const cleanTriggers: string[] = [];
  for (const trigger of triggers) {
    const cleaned = collapseWhitespace(trigger);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanTriggers.push(cleaned);
  }

  if (cleanTriggers.length === 0) {
    return truncateToLength(
      `${cleanTitle}. Use when the user asks about ${cleanTitle} or needs this procedure.`,
      SKILL_DESCRIPTION_MAX_LENGTH,
    );
  }

  const prefix = `${cleanTitle}. Use when: `;
  const included: string[] = [];
  for (const trigger of cleanTriggers) {
    const candidate = `${prefix}${[...included, trigger].join('; ')}.`;
    if (candidate.length > SKILL_DESCRIPTION_MAX_LENGTH) break;
    included.push(trigger);
  }
  if (included.length === 0) {
    const available = SKILL_DESCRIPTION_MAX_LENGTH - prefix.length - 1;
    if (available <= 0) return truncateToLength(prefix, SKILL_DESCRIPTION_MAX_LENGTH);
    return `${prefix}${truncateToLength(cleanTriggers[0], available)}.`;
  }
  let description = `${prefix}${included.join('; ')}.`;
  const remaining = cleanTriggers.length - included.length;
  if (remaining > 0) {
    const suffix = `; and ${remaining} more.`;
    description =
      prefix.length + included.join('; ').length + suffix.length <= SKILL_DESCRIPTION_MAX_LENGTH
        ? `${prefix}${included.join('; ')}${suffix}`
        : truncateToLength(description, SKILL_DESCRIPTION_MAX_LENGTH);
  }
  return description;
}

/** Map a plain skill description to a single Deck trigger (≤80 chars, word-boundary cut). */
export function triggerFromDescription(description: string): string {
  const cleaned = collapseWhitespace(description);
  if (cleaned.length <= MAX_TRIGGER_LENGTH) return cleaned;
  return truncateToLength(cleaned, MAX_TRIGGER_LENGTH).replace(/[,;:]+$/g, '');
}

/**
 * Validate frontmatter against the published Agent Skills specification.
 * Returns a list of human-readable issues (empty = valid). Used for exported
 * files in tests and available to callers that want spec feedback beyond the
 * tolerant importer.
 */
export function validateAgentSkillFrontmatter(
  frontmatter: Record<string, unknown>,
  folderName?: string,
): string[] {
  const issues: string[] = [];
  for (const key of Object.keys(frontmatter)) {
    if (!(AGENT_SKILL_FIELDS as readonly string[]).includes(key)) {
      issues.push(`unknown field "${key}" is not allowed by the Agent Skills specification`);
    }
  }

  const name = frontmatter.name;
  if (typeof name !== 'string' || name.trim() === '') {
    issues.push('name is required and must be a nonempty string');
  } else {
    if (name.length > SKILL_NAME_MAX_LENGTH) {
      issues.push(`name must be at most ${SKILL_NAME_MAX_LENGTH} characters (got ${name.length})`);
    }
    if (!SKILL_NAME_RE.test(name)) {
      issues.push(
        'name must contain only lowercase letters, numbers and single hyphens, and must not start or end with a hyphen',
      );
    }
    if (folderName !== undefined && name !== folderName) {
      issues.push(`name "${name}" does not match its parent folder "${folderName}"`);
    }
  }

  const description = frontmatter.description;
  if (typeof description !== 'string' || description.trim() === '') {
    issues.push('description is required and must be nonempty');
  } else if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    issues.push(
      `description must be at most ${SKILL_DESCRIPTION_MAX_LENGTH} characters (got ${description.length})`,
    );
  }

  if (frontmatter.license !== undefined && typeof frontmatter.license !== 'string') {
    issues.push('license must be a string');
  }
  if (frontmatter.compatibility !== undefined) {
    if (typeof frontmatter.compatibility !== 'string' || frontmatter.compatibility.trim() === '') {
      issues.push('compatibility must be a nonempty string');
    } else if (frontmatter.compatibility.length > SKILL_COMPATIBILITY_MAX_LENGTH) {
      issues.push(
        `compatibility must be at most ${SKILL_COMPATIBILITY_MAX_LENGTH} characters (got ${frontmatter.compatibility.length})`,
      );
    }
  }
  if (frontmatter.metadata !== undefined) {
    const metadata = frontmatter.metadata;
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      issues.push('metadata must be a map of string keys to string values');
    } else if (Object.values(metadata).some((value) => typeof value !== 'string')) {
      issues.push('metadata values must all be strings');
    }
  }
  if (frontmatter['allowed-tools'] !== undefined && typeof frontmatter['allowed-tools'] !== 'string') {
    issues.push('allowed-tools must be a space-separated string');
  }
  return issues;
}

function encodeDeckState(state: DeckSkillState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeDeckState(payload: string): DeckSkillState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new SkillParseError('Deck skill state block is corrupt (not valid base64url JSON)');
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.playbookId !== 'string' ||
    typeof parsed.title !== 'string' ||
    !Array.isArray(parsed.triggers) ||
    !Array.isArray(parsed.versions) ||
    !Array.isArray(parsed.patches)
  ) {
    throw new SkillParseError('Deck skill state block is corrupt (unexpected shape)');
  }
  return parsed as unknown as DeckSkillState;
}

/** Remove the trailing Deck state block (if any) and decode it. */
function extractDeckState(body: string): { body: string; state: DeckSkillState | null } {
  const withSeparator = STATE_AT_END_RE.exec(body);
  if (withSeparator) {
    return { body: body.slice(0, withSeparator.index), state: decodeDeckState(withSeparator[1]) };
  }
  const bare = STATE_AT_END_BARE_RE.exec(body);
  if (bare) {
    return { body: body.slice(0, bare.index), state: decodeDeckState(bare[1]) };
  }
  if (STATE_MARKER_RE.test(body)) {
    // A marker that is not at the end is user content, not our state block.
    return { body, state: null };
  }
  return { body, state: null };
}

function firstHeading(body: string): string | null {
  const match = /^#\s+(.+?)\s*#*\s*$/m.exec(body);
  if (!match) return null;
  const title = match[1]
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();
  return title || null;
}

function humanizeSkillName(name: string): string {
  const words = name.split('-').filter(Boolean).join(' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Playbook';
}

/**
 * Parse a `SKILL.md` document. Tolerant of spec-optional fields and extra
 * frontmatter (kept in `frontmatter` for review), strict about the two
 * things Deck cannot guess: a valid `name` matching its folder, and a
 * nonempty `description`. Title = Deck state title → frontmatter `title` →
 * first `# Heading` → humanised folder name. Triggers = exact Deck state
 * triggers when a state block is present, else the description mapped to a
 * single trigger.
 */
export function parseSkillMarkdown(
  raw: string,
  options: { folderName?: string } = {},
): ParsedSkillMarkdown {
  const { data, content } = matter(raw);
  const frontmatter = data as Record<string, unknown>;

  const nameFromFrontmatter = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  const name = nameFromFrontmatter || (options.folderName ? slugifySkillName(options.folderName) : '');
  if (!nameFromFrontmatter && !options.folderName) {
    throw new SkillParseError(
      'SKILL.md frontmatter requires a "name" (or import it with its parent folderName)',
    );
  }
  if (!isValidSkillName(name)) {
    throw new SkillParseError(
      `Invalid skill name "${name}": must be 1-${SKILL_NAME_MAX_LENGTH} chars of lowercase letters, numbers and single hyphens`,
    );
  }
  if (options.folderName !== undefined && name !== options.folderName) {
    throw new SkillParseError(
      `Skill name "${name}" must match its parent folder "${options.folderName}"`,
    );
  }

  const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  if (!description) {
    throw new SkillParseError('SKILL.md frontmatter requires a nonempty "description"');
  }

  // gray-matter already strips the frontmatter delimiter line; any leading
  // newline in `content` is real body content (a leading blank line must
  // survive a round-trip byte-identically), so do not slice it off.
  const { body, state } = extractDeckState(content);

  const titleFromFrontmatter =
    typeof frontmatter.title === 'string' && frontmatter.title.trim() ? frontmatter.title.trim() : null;
  const title =
    state?.title?.trim() || titleFromFrontmatter || firstHeading(body) || humanizeSkillName(name);

  const triggers = state ? [...state.triggers] : [triggerFromDescription(description)];

  return {
    name,
    folderName: options.folderName ?? name,
    title,
    description,
    triggers,
    body,
    frontmatter,
    ...(typeof frontmatter.license === 'string' ? { license: frontmatter.license } : {}),
    ...(typeof frontmatter.compatibility === 'string'
      ? { compatibility: frontmatter.compatibility }
      : {}),
    ...(isRecord(frontmatter.metadata)
      ? {
          metadata: Object.fromEntries(
            Object.entries(frontmatter.metadata).map(([key, value]) => [key, String(value)]),
          ) as Record<string, string>,
        }
      : {}),
    ...(typeof frontmatter['allowed-tools'] === 'string'
      ? { allowedTools: frontmatter['allowed-tools'] }
      : {}),
    ...(state?.exec !== undefined ? { exec: state.exec } : {}),
    ...(state?.skill !== undefined ? { skill: state.skill } : {}),
    deckState: state,
  };
}

/**
 * Recursively find `SKILL.md` files under a root (a file path named
 * `SKILL.md` returns itself). Sorted; `node_modules`/`.git` are skipped.
 * This is the discovery half of the importer — Tack's copy of this helper
 * should be deleted in favour of this one.
 */
export function findSkillFiles(rootDir: string): string[] {
  const stat = fs.statSync(rootDir);
  if (stat.isFile()) {
    return path.basename(rootDir) === 'SKILL.md' ? [rootDir] : [];
  }
  const found: string[] = [];
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(entryPath);
      } else if (entry.isFile() && entry.name === 'SKILL.md') {
        found.push(entryPath);
      }
    }
  };
  walk(rootDir);
  return found.sort();
}

/** Read and parse one `SKILL.md` file, enforcing folder/name agreement. */
export function parseSkillFile(filePath: string): ParsedSkillMarkdown {
  const raw = fs.readFileSync(filePath, 'utf8');
  const folderName = path.basename(path.dirname(path.resolve(filePath)));
  return { ...parseSkillMarkdown(raw, { folderName }), sourcePath: filePath };
}

function toDeckSkillPatch(patch: PlaybookPatch | DeckSkillPatch): DeckSkillPatch {
  return {
    id: patch.id,
    kind: patch.kind,
    opsJson: patch.opsJson,
    rationale: patch.rationale,
    source: patch.source,
    sourceRef: patch.sourceRef,
    evidenceJson: patch.evidenceJson,
    conflictsJson: patch.conflictsJson,
    createdAt: patch.createdAt,
    // Never substitute the current version: a patch keeps the base it was
    // recorded against (null when unknown, e.g. legacy rows), so exporting
    // after the playbook moved on does not rebind it.
    baseVersionId: patch.baseVersionId ?? null,
  };
}

/**
 * Export one playbook as a portable skill folder payload. Only `name` +
 * `description` go into frontmatter; the active body is the current playbook
 * body verbatim (open proposals are NOT written into it — they are encoded
 * in the trailing state block), followed by that block.
 */
export function exportPlaybookAsSkill(
  playbook: Playbook,
  options: {
    versions?: PlaybookVersion[];
    patches?: Array<PlaybookPatch | DeckSkillPatch>;
    currentVersionId?: string | null;
    folderName?: string;
  } = {},
): SkillExport {
  const name = options.folderName ?? skillNameFromPlaybook(playbook);
  if (!isValidSkillName(name)) {
    throw new SkillParseError(`Invalid skill name "${name}" for folder export`);
  }
  const description = descriptionFromTriggers(playbook.title, playbook.triggers);

  const versions = [...(options.versions ?? [])]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((version) => ({
      id: version.id,
      title: version.title,
      body: version.body,
      triggers: [...version.triggers],
      patchId: version.patchId,
      actor: version.actor,
      createdAt: version.createdAt,
    }));
  const currentVersionId = options.currentVersionId ?? versions[0]?.id ?? null;

  const patches = (options.patches ?? [])
    .filter((patch) => ('status' in patch ? patch.status === 'proposed' : true))
    .map((patch) => toDeckSkillPatch(patch));

  const state: DeckSkillState = {
    v: 1,
    playbookId: playbook.id,
    title: playbook.title,
    triggers: [...playbook.triggers],
    ...(playbook.exec !== undefined ? { exec: playbook.exec } : {}),
    ...(playbook.skill !== undefined ? { skill: playbook.skill } : {}),
    currentVersionId,
    versions,
    patches,
  };

  const bodyWithState = `${playbook.body}\n<!-- agent-deck:skill-state:v1:${encodeDeckState(state)} -->\n`;
  const markdown = matter.stringify(bodyWithState, { name, description });

  return {
    folderName: name,
    name,
    title: playbook.title,
    description,
    triggers: [...playbook.triggers],
    frontmatter: { name, description },
    markdown,
    state,
  };
}

/** Export a playbook from the DB, gathering its versions and open patches. */
export async function buildSkillExportFromDb(
  db: DatabaseManager,
  playbookId: string,
  options: { folderName?: string } = {},
): Promise<SkillExport & { playbook: Playbook }> {
  const playbook = await db.getPlaybook(playbookId);
  if (!playbook) {
    throw new Error(`Playbook not found: ${playbookId}`);
  }
  const [versions, patches] = await Promise.all([
    db.listPlaybookVersions(playbookId),
    db.listProposedPatchesForPlaybook(playbookId),
  ]);
  // listPlaybookVersions is newest-first (createdAt DESC, rowid DESC), so its
  // head is the current version even when timestamps tie.
  return {
    playbook,
    ...exportPlaybookAsSkill(playbook, {
      versions,
      patches,
      currentVersionId: versions[0]?.id ?? null,
      ...options,
    }),
  };
}

/** Write an export as `<parentDir>/<folderName>/SKILL.md`, unchanged for Claude Code/Codex. */
export function writeSkillExportFolder(
  exported: Pick<SkillExport, 'folderName' | 'markdown'>,
  parentDir: string,
): string {
  if (!isValidSkillName(exported.folderName)) {
    throw new SkillParseError(`Invalid skill folder name "${exported.folderName}"`);
  }
  const folder = path.join(parentDir, exported.folderName);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'SKILL.md'), exported.markdown, 'utf8');
  return folder;
}

export type SkillImportResult = {
  playbook: Playbook;
  parsed: ParsedSkillMarkdown;
  folderName: string;
  name: string;
  versionsRestored: number;
  patchesRestored: number;
  importedVersionIds: string[];
  importedPatchIds: string[];
  /** Restored current version id (mapped when the original id was taken), or null. */
  currentVersionId: string | null;
};

/**
 * Import a skill (raw markdown or a parsed skill) into Deck for review.
 * Creates the playbook from title/triggers/body; when the file carries a
 * Deck state block and `preserveDeckState` is not false, version history and
 * still-open patches are restored against the new playbook. Original ids are
 * preserved when free in the target Deck; when an id is taken (e.g.
 * re-importing into the source Deck, where the playbook itself is suffixed)
 * the restored row gets a fresh id and every reference to it — version
 * patchIds, patch baseVersionId, currentVersionId — is remapped to match,
 * so the imported copy never silently loses its open proposals. Triggers
 * carried by Deck state are restored exactly as stored (legacy
 * case-duplicates/padded entries included); triggers from a plain import
 * (description-derived) are normalized as on create.
 */
export async function importSkillIntoDeck(
  deps: { db: DatabaseManager; playbookManager: PlaybookManager },
  input: string | ParsedSkillMarkdown,
  options: { folderName?: string; deckId?: string; preserveDeckState?: boolean } = {},
): Promise<SkillImportResult> {
  const parsed =
    typeof input === 'string'
      ? parseSkillMarkdown(input, { folderName: options.folderName })
      : input;
  if (options.folderName !== undefined && parsed.name !== options.folderName) {
    throw new SkillParseError(
      `Skill name "${parsed.name}" must match its parent folder "${options.folderName}"`,
    );
  }
  const state = options.preserveDeckState === false ? null : parsed.deckState;

  const playbook = await deps.playbookManager.createImportedPlaybook({
    id: state?.playbookId,
    title: parsed.title,
    body: parsed.body,
    triggers: parsed.triggers,
    // State-backed triggers are the stored list, restored exactly (legacy
    // case-duplicates/padding included); only plain imports normalize.
    preserveExactTriggers: state !== null,
    exec: state?.exec,
    skill: state?.skill,
  });

  const importedVersionIds: string[] = [];
  const importedPatchIds: string[] = [];
  let versionsRestored = 0;
  let patchesRestored = 0;
  let currentVersionId: string | null = null;
  if (state) {
    // Plan id remaps up front: ids already taken in this Deck (or planned
    // for an earlier row in this same import) get fresh ids.
    const versionIdByOriginal = new Map<string, string>();
    const plannedVersionIds = new Set<string>();
    for (const version of state.versions) {
      if (versionIdByOriginal.has(version.id)) continue;
      let candidate = version.id;
      while (plannedVersionIds.has(candidate) || (await deps.db.getPlaybookVersion(candidate))) {
        candidate = generateId();
      }
      plannedVersionIds.add(candidate);
      versionIdByOriginal.set(version.id, candidate);
    }
    const patchIdByOriginal = new Map<string, string>();
    const plannedPatchIds = new Set<string>();
    for (const patch of state.patches) {
      if (patchIdByOriginal.has(patch.id)) continue;
      let candidate = patch.id;
      while (plannedPatchIds.has(candidate) || (await deps.db.getPlaybookPatch(candidate))) {
        candidate = `pp_${generateShortId()}`;
      }
      plannedPatchIds.add(candidate);
      patchIdByOriginal.set(patch.id, candidate);
    }

    currentVersionId = state.currentVersionId
      ? (versionIdByOriginal.get(state.currentVersionId) ?? null)
      : null;

    // Exported versions are newest-first. Inserting oldest-first (with the
    // current version explicitly last) restores rowid order, so listing by
    // (createdAt DESC, rowid DESC) recovers the original current version
    // even when several versions share a timestamp.
    const insertionOrder = [...state.versions].reverse();
    if (state.currentVersionId) {
      const currentIndex = insertionOrder.findIndex((v) => v.id === state.currentVersionId);
      if (currentIndex >= 0) {
        const [current] = insertionOrder.splice(currentIndex, 1);
        insertionOrder.push(current);
      }
    }
    for (const version of insertionOrder) {
      const versionId = versionIdByOriginal.get(version.id)!;
      await deps.db.createPlaybookVersion({
        id: versionId,
        playbookId: playbook.id,
        title: version.title,
        body: version.body,
        triggers: [...version.triggers],
        patchId: version.patchId
          ? (patchIdByOriginal.get(version.patchId) ?? version.patchId)
          : null,
        actor: version.actor,
        createdAt: version.createdAt,
      });
      importedVersionIds.push(versionId);
      versionsRestored += 1;
    }

    for (const patch of state.patches) {
      const patchId = patchIdByOriginal.get(patch.id)!;
      await deps.db.createPlaybookPatch({
        id: patchId,
        kind: patch.kind,
        playbookId: playbook.id,
        opsJson: patch.opsJson,
        rationale: patch.rationale,
        source: patch.source,
        sourceRef: patch.sourceRef,
        evidenceJson: patch.evidenceJson,
        conflictsJson: patch.conflictsJson,
        // Restore the recorded base, remapped to the restored version;
        // a base outside the exported history cannot be honoured.
        baseVersionId: patch.baseVersionId
          ? (versionIdByOriginal.get(patch.baseVersionId) ?? null)
          : null,
        createdAt: patch.createdAt,
      });
      importedPatchIds.push(patchId);
      patchesRestored += 1;
    }
  }

  if (options.deckId) {
    await deps.playbookManager.addToDeck({ deckId: options.deckId, playbookId: playbook.id });
  }

  return {
    playbook,
    parsed,
    folderName: parsed.folderName,
    name: parsed.name,
    versionsRestored,
    patchesRestored,
    importedVersionIds,
    importedPatchIds,
    currentVersionId,
  };
}
