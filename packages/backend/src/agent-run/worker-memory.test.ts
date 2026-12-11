import { describe, expect, it } from 'vitest';

import {
  resolveWorkerMemoryLimits,
  workerUnitName,
  workerWasOomKilled,
  wrapWorkerCommand,
} from './worker-memory';

describe('worker memory containment', () => {
  it('is disabled unless both Agent Box supplied limits are present', () => {
    expect(resolveWorkerMemoryLimits({})).toBeUndefined();
    expect(() => resolveWorkerMemoryLimits({ AGENT_DECK_WORKER_MEMORY_MAX: '3G' })).toThrow(
      'must be configured together',
    );
    expect(
      resolveWorkerMemoryLimits({
        AGENT_DECK_WORKER_MEMORY_MAX: '3G',
        AGENT_DECK_WORKER_MEMORY_HIGH: '2500M',
      }),
    ).toEqual({ max: '3G', high: '2500M' });
  });

  it('builds a unique transient user service outside the system service hierarchy', () => {
    const unit = workerUnitName('run-20261211T212300-abcdef');
    expect(wrapWorkerCommand('/usr/bin/codex', ['exec', '$HOME'], unit, { max: '3G', high: '2500M' }, { ZED: 'secret', ALPHA: 'value' }))
      .toEqual({
        command: 'systemd-run',
        args: [
          '--user', '--wait', '--collect', '--pipe', '--same-dir', '--expand-environment=no',
          `--unit=${unit}`,
          '--property=Type=exec',
          '--property=KillMode=control-group',
          '--property=OOMPolicy=kill',
          '--property=MemoryHigh=2500M',
          '--property=MemoryMax=3G',
          '--setenv=ALPHA', '--setenv=ZED',
          '--', '/usr/bin/env', '/usr/bin/codex', 'exec', '$HOME',
        ],
      });
  });

  it('recognizes systemd cgroup OOM results without treating ordinary SIGKILL as OOM', () => {
    expect(workerWasOomKilled('Finished with result: oom-kill')).toBe(true);
    expect(workerWasOomKilled('Result=oom-kill')).toBe(true);
    expect(workerWasOomKilled('status=9/KILL')).toBe(false);
  });
});
