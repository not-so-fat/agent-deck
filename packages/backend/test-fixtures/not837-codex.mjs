#!/usr/bin/env node
/** Destructive configured-service fixture for worker cgroup containment. */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.169.0 fixture');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.error('Logged in using configured VPS fixture');
  process.exit(0);
}

const prompt = args.at(-1);
const cgroup = readFileSync('/proc/self/cgroup', 'utf8').trim();
const thread = prompt === 'exceed-memory-cap' ? 'thread-doomed' : 'thread-survivor';
console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }));
console.log(
  JSON.stringify({ type: 'item.completed', item: { id: 'cgroup', type: 'agent_message', text: cgroup } }),
);

// Leave enough time for the external fixture to inspect both live units.
await new Promise((resolve) => setTimeout(resolve, 1500));
if (prompt === 'exceed-memory-cap') {
  const pages = [];
  while (true) {
    const page = Buffer.allocUnsafe(8 * 1024 * 1024);
    page.fill(0xa5);
    pages.push(page);
  }
}

await new Promise((resolve) => setTimeout(resolve, 3000));
console.log(
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'done', type: 'agent_message', text: 'survivor completed' },
  }),
);
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
