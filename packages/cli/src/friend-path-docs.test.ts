import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { getCliPackageRoot } from './paths';

function repoRoot(): string {
  return path.resolve(getCliPackageRoot(), '..', '..');
}

function readFriendPath(): { file: string; lines: string[] } {
  const file = path.join(repoRoot(), 'docs', 'FRIEND_PATH.md');
  expect(fs.existsSync(file), `expected the friend path at ${file}`).toBe(true);
  return { file, lines: fs.readFileSync(file, 'utf8').split('\n') };
}

describe('friend path', () => {
  it('relative doc links resolve to files that exist', () => {
    const { file, lines } = readFriendPath();
    const docsDir = path.dirname(file);
    const linkPattern = /\[[^\]]*\]\(([^)\s]+)\)/g;
    let checked = 0;
    for (const line of lines) {
      for (const match of line.matchAll(linkPattern)) {
        const target = match[1];
        if (
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('#') ||
          target.startsWith('mailto:')
        ) {
          continue;
        }
        const targetFile = target.split('#')[0];
        checked += 1;
        expect(
          fs.existsSync(path.resolve(docsDir, targetFile)),
          `broken docs link: ${target} (in ${file})`,
        ).toBe(true);
      }
    }
    expect(checked, 'expected at least one relative link in the friend path').toBeGreaterThan(0);
  });
});
