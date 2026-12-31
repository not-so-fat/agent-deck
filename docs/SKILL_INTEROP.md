# Import/export playbooks as Agent Skills (`SKILL.md`)

Deck playbooks can be imported from, and exported to, a plain
[Agent Skills](https://agentskills.io/specification) folder — one folder that
Claude Code and Codex both load unchanged. See [Architecture](../ARCHITECTURE.md#owns) for playbook review.
A skill folder is a portable snapshot, not a live mirror (there
is no automatic syncing in either direction).

The reusable logic lives in
`packages/backend/src/playbooks/skill-interop.ts` and is published as
`@agent-deck/backend/playbooks/skill-interop`. Other projects
should depend on that entry point instead of keeping a private copy of the
parser/discovery helpers (`parseSkillMarkdown`, `findSkillFiles`,
`parseSkillFile`).

## Mapping

| Deck playbook | Exported `SKILL.md` |
|---|---|
| slug from `pb_…` id (e.g. `hiring-inbox`) | frontmatter `name`, and the folder name (they must agree) |
| title + triggers | frontmatter `description`: `"<Title>. Use when: <trigger>; … ."` (≤1024 chars) |
| body | Markdown body, verbatim |
| exact ordered triggers, version history, open patches | trailing `<!-- agent-deck:skill-state:v1:… -->` block (base64url JSON) |

The internal file-store format (`packages/backend/src/store/playbook-codec.ts`)
is separate and unchanged; this portable format never writes Deck ids, deck
links or timestamps into frontmatter.

### Triggers ↔ description

- A **plain** skill has no trigger list, so its `description` maps to one
  trigger (truncated at a word boundary to Deck's 80-char trigger limit).
- On export, triggers are **expressed in the description** so any client can
  see when the skill applies.
- Exact, ordered triggers are preserved independently of description
  formatting in the state block. This matters when the list is empty (the
  description falls back to a title-based “use when …” sentence) or long
  (more triggers than fit in 1024 chars: leading triggers are shown, the
  rest summarised as “and N more” — the state block still carries all of
  them, punctuation included). A state-backed import restores that list
  exactly as stored — legacy entries that create-time normalization would
  trim, collapse, or case-dedupe (e.g. `Review PR` alongside `review pr`)
  survive the round-trip; only plain (description-derived) imports are
  normalized.

### Review state

Only **open (proposed) patches** are exported, and only as encoded data in
the state block — pending proposals never appear in the active instructions
(the body Claude Code/Codex load). On import the block is stripped, the
body is recovered byte-for-byte, version history is restored with its
original ids/timestamps (current version = newest), and each open patch is
restored still `proposed` against the imported playbook, bound to the
version it was open against at export (`baseVersionId` in the state).

If a Deck state block is present but corrupt, import fails loudly instead
of silently dropping triggers/history. Resolved (accepted/rejected) patches
are Deck history, not portable review state, and are not exported.

## Import (explicit, for review)

Programmatic:

```ts
import {
  findSkillFiles,
  parseSkillFile,
  importSkillIntoDeck,
} from '@agent-deck/backend/playbooks/skill-interop';

for (const file of findSkillFiles('./vendor-skills')) {
  const parsed = parseSkillFile(file); // title, triggers, body
  await importSkillIntoDeck({ db, playbookManager }, parsed, { deckId });
}
```

HTTP (dashboard only, like playbook creation):
`POST /api/playbooks/skill-import` with
`{ folderName?, markdown?, files?, deckId?, preserveDeckState? }`
(`files: { "SKILL.md": "…" }` is accepted; only `SKILL.md` is imported).
The parser is strict that the frontmatter `name` matches `folderName` and
that `description` is nonempty; the resulting title is the state/frontmatter
title, else the first `# Heading`, else the humanised folder name.
Id/title collisions in the target Deck are suffixed, never overwritten.

## Export

Programmatic: `buildSkillExportFromDb(db, playbookId)` (gathers versions +
open patches) or `exportPlaybookAsSkill(playbook, { versions, patches })`,
then `writeSkillExportFolder(export, parentDir)` writes
`<parentDir>/<folderName>/SKILL.md`.

HTTP: `GET /api/playbooks/:id/skill-export` returns
`{ folderName, name, frontmatter, markdown, files: { "SKILL.md": … } }`.
Agent-session reads stay scoped to the bound deck; the dashboard may export
any playbook.

Copy the resulting folder into a skills directory unchanged, e.g.
`.claude/skills/<folderName>/` or `.codex/skills/<folderName>/`, and both
clients discover the same `name`/`description` and load the same body.
Edits made inside a client do not flow back automatically — re-import the
folder explicitly when you want Deck to review them.

## Specification conformance

Exported frontmatter contains only `name` and `description`:
name is 1–64 chars of lowercase letters/digits/single hyphens matching the
folder; description is nonempty and ≤1024 chars. `validateAgentSkillFrontmatter`
checks a parsed frontmatter object against the published spec (allowed
fields, lengths, folder agreement) and returns readable issues.

## Manual client check (operator)

To verify a real export in both clients: export a playbook, write the
folder unmodified into a scratch workspace's skills directory for Claude
Code and for Codex, start each client in that workspace, confirm the skill
is discovered, then ask a question matching its description and confirm the
expected instructions load. Record the result in the PR.

## Verification evidence

- Local full suite: `npm test` (root `package.json` test script) exits 0,
  including `packages/backend/src/playbooks/skill-interop.test.ts`
  (11 tests). Run at the current head before merge; targeted confirmation:
  `npm --workspace packages/backend exec -- vitest run src/playbooks/skill-interop.test.ts`
  reports 11 passed.
- Red-first regeneration for the round-1 criteria: the issue base
  (`ae4541f`) has no `skill-interop` module, so a plain base checkout
  stops at a missing-module import error with zero tests executed. To get
  defect-specific pre-fix failures instead, the importer/exporter defects
  the tests were written to catch were reintroduced as targeted mutations
  (title taken from the humanised folder name instead of the first heading
  and no description-derived trigger; Deck state block dropped on parse so
  ordered triggers are lost; exported description omitting triggers and the
  spec validator returning no issues) and each test failed on its own
  acceptance assertion — e.g. `expected 'Pdf processing' to be
  'PDF processing'`, `expected [] to deeply equal [trigger…]`, and
  `expected 'Spec Check.' to contain 'spec check'`. The repair-round tests
  were likewise re-run against the pre-repair implementation (`fc0d672`
  non-test files) and failed on their specific assertions (leading blank
  line dropped, current version mis-recovered on timestamp ties, patch
  rebased to the current version, colliding re-import losing its patch).
  The exact-trigger regression test was run against the pre-fix
  implementation and failed on its own assertion (`expected
  [ 'Review PR', 'padded trigger' ] to deeply equal
  [ 'Review PR', 'review pr', '  padded   trigger  ' ]`), then passed
  at the fixed head.
