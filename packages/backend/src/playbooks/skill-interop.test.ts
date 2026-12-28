import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import Fastify from 'fastify';
import { DatabaseManager } from '../models/database';
import { PlaybookManager } from './playbook-manager';
import { PatchManager } from './patch-manager';
import {
  buildSkillExportFromDb,
  descriptionFromTriggers,
  exportPlaybookAsSkill,
  findSkillFiles,
  importSkillIntoDeck,
  parseSkillFile,
  parseSkillMarkdown,
  validateAgentSkillFrontmatter,
  writeSkillExportFolder,
} from './skill-interop';
import { registerPlaybookRoutes } from '../routes/playbooks';
import { dashboardAuthHeaders } from '../test/auth-fixtures';
import { TrustedSessionStore } from '../trusted-session/store';

function tmpDbPath(label: string): string {
  return path.join(os.tmpdir(), `agent-deck-${label}-${Date.now()}-${Math.random()}.db`);
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('skill-interop: third-party import', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-skill-fixture-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('imports a folder with SKILL.md and no Deck metadata (title, description trigger, body)', async () => {
    const skillDir = path.join(root, 'pdf-processing');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: pdf-processing',
        'description: Extract text from PDF files',
        '---',
        '# PDF processing',
        '',
        'Use the PDF tools to extract text, then summarise.',
        '',
      ].join('\n'),
    );
    // An unrelated file must not be discovered as a skill.
    fs.writeFileSync(path.join(skillDir, 'README.md'), '# not a skill\n');

    const found = findSkillFiles(root);
    expect(found).toEqual([path.join(skillDir, 'SKILL.md')]);

    const parsed = parseSkillFile(found[0]);
    expect(parsed.name).toBe('pdf-processing');
    expect(parsed.folderName).toBe('pdf-processing');
    expect(parsed.title).toBe('PDF processing');
    expect(parsed.triggers).toEqual(['Extract text from PDF files']);
    expect(parsed.body).toContain('# PDF processing');
    expect(parsed.body).toContain('Use the PDF tools to extract text');
    expect(parsed.deckState).toBeNull();

    const dbPath = tmpDbPath('skill-import');
    const db = new DatabaseManager(dbPath);
    try {
      const manager = new PlaybookManager(db);
      const result = await importSkillIntoDeck({ db, playbookManager: manager }, parsed, {
        folderName: 'pdf-processing',
      });
      expect(result.playbook.title).toBe('PDF processing');
      expect(result.playbook.triggers).toEqual(['Extract text from PDF files']);
      expect(result.playbook.body).toContain('Use the PDF tools to extract text');
    } finally {
      db.close();
      fs.rmSync(dbPath, { force: true });
    }
  });

  it('rejects a folder/name mismatch on parse', () => {
    const raw = '---\nname: one-name\ndescription: Something useful\n---\nBody\n';
    expect(() => parseSkillMarkdown(raw, { folderName: 'other-name' })).toThrow(/parent folder|folderName|match/);
  });
});

describe('skill-interop: Deck round-trip (versions + open patch)', () => {
  const dbPaths: string[] = [];
  afterEach(() => {
    for (const p of dbPaths.splice(0)) fs.rmSync(p, { force: true });
  });

  function makeDb(label: string) {
    const dbPath = tmpDbPath(label);
    dbPaths.push(dbPath);
    return new DatabaseManager(dbPath);
  }

  it('export then import recovers body, ordered triggers, version history/current version, and the open patch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-skill-export-'));
    try {
      const db1 = makeDb('skill-src');
      const manager1 = new PlaybookManager(db1);
      const patchManager1 = new PatchManager(db1, manager1);

      const triggers = [
        'fix: the "quoted" thing?',
        'review PR (carefully); then ship!',
        'what about — punctuation…',
      ];
      const bodyV1 = '## Steps\n\n1. Draft the change.\n';
      const bodyV2 = '## Steps\n\n1. Draft the change.\n2. Add tests.\n';
      const bodyCurrent =
        '## Steps\n\n1. First: do x.\n2. Second — do y.\n\n```sh\necho "hi: there"\n```\n\n## Gotchas\n- Keep it short.\n';

      const playbook = await manager1.create({ title: 'Punctuation Playbook', body: bodyV1, triggers });
      await patchManager1.snapshotVersion(playbook, null, 'user');
      await delay(10);
      const v2pb = await manager1.update(playbook.id, { body: bodyV2 });
      await patchManager1.snapshotVersion(v2pb!, null, 'user');
      await delay(10);
      const current = await manager1.update(playbook.id, { body: bodyCurrent });
      await patchManager1.snapshotVersion(current!, null, 'user');
      const versionsBefore = await db1.listPlaybookVersions(playbook.id);
      expect(versionsBefore).toHaveLength(3);
      const currentVersionId = versionsBefore[0].id;

      const proposed = await patchManager1.propose(
        {
          kind: 'update',
          playbook_id: playbook.id,
          ops: [{ op: 'add_item', section: 'Gotchas', text: 'Pending secret lesson XYZ.' }],
          rationale: 'User correction pending review',
          evidence: { failure_summary: 'Missed a step', user_feedback_excerpt: 'always check' },
        },
        'ide',
        'session-1',
      );
      if (proposed.kind === 'signal_only') throw new Error('expected patch');
      const patchId = proposed.patch.id;

      const exported = await buildSkillExportFromDb(db1, playbook.id);
      expect(exported.folderName).toBe(exported.frontmatter.name);
      expect(exported.markdown).not.toContain('Pending secret lesson XYZ');

      // Write the folder unchanged, rediscover it exactly as a client would.
      const folderPath = writeSkillExportFolder(exported, dir);
      expect(path.basename(folderPath)).toBe(exported.folderName);
      expect(findSkillFiles(dir)).toEqual([path.join(folderPath, 'SKILL.md')]);
      const rediscovered = parseSkillFile(path.join(folderPath, 'SKILL.md'));
      expect(rediscovered.triggers).toEqual(triggers);
      expect(rediscovered.body).toBe(bodyCurrent);

      // Import into a fresh Deck.
      const db2 = makeDb('skill-dst');
      const manager2 = new PlaybookManager(db2);
      const patchManager2 = new PatchManager(db2, manager2);
      const imported = await importSkillIntoDeck(
        { db: db2, playbookManager: manager2 },
        exported.markdown,
        { folderName: exported.folderName },
      );

      expect(imported.playbook.id).toBe(playbook.id);
      expect(imported.playbook.title).toBe('Punctuation Playbook');
      expect(imported.playbook.body).toBe(bodyCurrent);
      expect(imported.playbook.triggers).toEqual(triggers);

      const versionsAfter = await db2.listPlaybookVersions(playbook.id);
      expect(versionsAfter.map((v) => v.id).sort()).toEqual(versionsBefore.map((v) => v.id).sort());
      expect(versionsAfter[0].id).toBe(currentVersionId);
      expect(versionsAfter[0].body).toBe(bodyCurrent);
      expect(versionsAfter.map((v) => v.body).sort()).toEqual(
        [bodyV1, bodyV2, bodyCurrent].sort(),
      );

      const openPatches = await db2.listProposedPatchesForPlaybook(playbook.id);
      expect(openPatches).toHaveLength(1);
      expect(openPatches[0].id).toBe(patchId);
      expect(openPatches[0].status).toBe('proposed');
      expect(openPatches[0].opsJson).toBe(proposed.patch.opsJson);

      // The patch still applies against its original (current) version body.
      const preview = await patchManager2.preview(patchId);
      expect(preview?.before.body).toBe(bodyCurrent);
      expect(preview?.after.body).toContain('Pending secret lesson XYZ.');

      // Re-exporting the imported playbook keeps the patch bound to that version id.
      const reExported = await buildSkillExportFromDb(db2, playbook.id);
      const reparsed = parseSkillMarkdown(reExported.markdown, { folderName: reExported.folderName });
      expect(reparsed.deckState?.patches[0].id).toBe(patchId);
      expect(reparsed.deckState?.patches[0].baseVersionId).toBe(currentVersionId);
      expect(reparsed.deckState?.currentVersionId).toBe(currentVersionId);

      db1.close();
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles empty and long trigger lists without invalid frontmatter or losing round-trip data', async () => {
    const db1 = makeDb('skill-triggers');
    const manager1 = new PlaybookManager(db1);

    // Empty triggers
    const empty = await manager1.create({ title: 'No Triggers', body: 'Body\n', triggers: [] });
    const emptyExport = exportPlaybookAsSkill(empty);
    expect(emptyExport.frontmatter.description.length).toBeGreaterThan(0);
    expect(emptyExport.frontmatter.description.length).toBeLessThanOrEqual(1024);
    expect(parseSkillMarkdown(emptyExport.markdown).triggers).toEqual([]);
    expect(parseSkillMarkdown(emptyExport.markdown).body).toBe('Body\n');

    // Long (legacy, over the create cap of 16) trigger list
    const many = Array.from({ length: 20 }, (_, i) => `legacy trigger number ${i} with words`);
    const legacy = await db1.createPlaybook({
      id: 'pb_legacy_many',
      title: 'Legacy Many',
      body: 'Legacy body\n',
      triggers: many,
    });
    const longExport = exportPlaybookAsSkill(legacy);
    expect(longExport.frontmatter.description.length).toBeLessThanOrEqual(1024);
    expect(longExport.frontmatter.description).toContain(many[0]);
    const reparsed = parseSkillMarkdown(longExport.markdown, { folderName: longExport.folderName });
    expect(reparsed.triggers).toEqual(many);

    const db2 = makeDb('skill-triggers-dst');
    const manager2 = new PlaybookManager(db2);
    const imported = await importSkillIntoDeck({ db: db2, playbookManager: manager2 }, longExport.markdown, {
      folderName: longExport.folderName,
    });
    expect(imported.playbook.triggers).toEqual(many);

    // Description helper also stays in bounds for a huge list.
    const huge = descriptionFromTriggers('T', Array.from({ length: 100 }, (_, i) => `trigger ${i} ${'x'.repeat(40)}`));
    expect(huge.length).toBeLessThanOrEqual(1024);
    expect(huge.length).toBeGreaterThan(0);

    db1.close();
    db2.close();
  });
});

describe('skill-interop: Agent Skills specification', () => {
  it('exported frontmatter passes the published spec; invalid control fails', async () => {
    const dbPath = tmpDbPath('skill-spec');
    const db = new DatabaseManager(dbPath);
    try {
      const manager = new PlaybookManager(db);
      const playbook = await manager.create({
        title: 'Spec Check',
        body: '# Spec Check\n\nDo the thing.\n',
        triggers: ['spec check', 'validate skill'],
      });
      const exported = exportPlaybookAsSkill(playbook);
      const { data } = matter(exported.markdown);

      expect(exported.folderName).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(exported.folderName.length).toBeLessThanOrEqual(64);
      expect(data.name).toBe(exported.folderName);
      expect(typeof data.description).toBe('string');
      expect((data.description as string).length).toBeGreaterThan(0);
      expect((data.description as string).length).toBeLessThanOrEqual(1024);
      expect(data.description as string).toContain('spec check');
      expect(data.description as string).toContain('validate skill');
      expect(Object.keys(data).sort()).toEqual(['description', 'name']);
      expect(validateAgentSkillFrontmatter(data, exported.folderName)).toEqual([]);

      const invalid = {
        name: 'Bad_Name--x',
        description: '',
        bogus: true,
        compatibility: 'x'.repeat(501),
      };
      const issues = validateAgentSkillFrontmatter(invalid, 'some-other-folder');
      expect(issues.length).toBeGreaterThanOrEqual(4);
      expect(issues.join('\n')).toMatch(/name/);
      expect(issues.join('\n')).toMatch(/description/);
      expect(issues.join('\n')).toMatch(/folder|match/);
      expect(issues.join('\n')).toMatch(/bogus|unknown|not allowed/);
      expect(issues.join('\n')).toMatch(/compatibility/);
    } finally {
      db.close();
      fs.rmSync(dbPath, { force: true });
    }
  });
});

describe('skill-interop: routes', () => {
  const servers: Array<Awaited<ReturnType<typeof Fastify>>> = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()?.close();
  });

  it('dashboard imports a SKILL.md and exports the same folder shape', async () => {
    const dbPath = tmpDbPath('skill-routes');
    const db = new DatabaseManager(dbPath);
    const store = new TrustedSessionStore(db.getSqliteDatabase());
    const fastify = Fastify();
    fastify.decorate('db', db);
    fastify.decorate('trustedSessionStore', store);
    fastify.decorate('playbookManager', new PlaybookManager(db));
    fastify.decorate('patchManager', new PatchManager(db, fastify.playbookManager as PlaybookManager));
    await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
    await fastify.ready();
    servers.push(fastify);

    try {
      const headers = dashboardAuthHeaders(store);
      const markdown = [
        '---',
        'name: route-skill',
        'description: Route-level imported skill',
        '---',
        '# Route skill',
        '',
        'Imported through the route.',
        '',
      ].join('\n');

      const importRes = await fastify.inject({
        method: 'POST',
        url: '/api/playbooks/skill-import',
        headers,
        payload: { folderName: 'route-skill', markdown },
      });
      expect(importRes.statusCode).toBe(201);
      const imported = importRes.json() as {
        success: boolean;
        data: { playbook: { id: string; title: string; triggers: string[] } };
      };
      expect(imported.data.playbook.title).toBe('Route skill');
      expect(imported.data.playbook.triggers).toEqual(['Route-level imported skill']);

      const exportRes = await fastify.inject({
        method: 'GET',
        url: `/api/playbooks/${imported.data.playbook.id}/skill-export`,
        headers,
      });
      expect(exportRes.statusCode).toBe(200);
      const exported = exportRes.json() as {
        success: boolean;
        data: { folderName: string; markdown: string };
      };
      expect(exported.data.folderName).toBe('route-skill');
      expect(exported.data.markdown).toContain('name: route-skill');
      expect(exported.data.markdown).toContain('Imported through the route.');
    } finally {
      db.close();
      fs.rmSync(dbPath, { force: true });
    }
  });
});
