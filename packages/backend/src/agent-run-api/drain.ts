import { randomBytes } from 'node:crypto';

import type { AgentRunDrainOutcome, AgentRunDrainStatus } from '@agent-deck/shared';

/**
 * NOT-750: daemon-managed run admission and the operator drain before a
 * planned restart.
 *
 * Every daemon launch surface (grant `POST /api/agent-runs` and trusted MCP
 * `start_run`) calls {@link RunAdmission.admit} synchronously before it
 * launches, and {@link RunAdmission.settle} when the launch returns. A drain
 * closes admission first — synchronously, so no launch can slip between the
 * close and the observation — then counts in-flight launches, tracked runs
 * whose completion handling has not finished, and the run service's own live
 * runs. Nothing is canceled: runs finish naturally.
 *
 * States: `open` → `draining` (admission closed, waiting) → `held` (nothing
 * remains; admission stays closed until the daemon stops, or until the
 * bounded hold expires for an abandoned restart) or back to `open` on
 * timeout or release. One drain at a time: a concurrent acquisition is
 * refused, never merged or stolen.
 */

export type RunAdmissionOptions = {
  /** The run service's in-process live runs. */
  liveRunIds: () => string[];
  now?: () => number;
  /** Poll cadence while draining. */
  pollMs?: number;
  log?: (message: string) => void;
};

type DrainState =
  | { kind: 'open' }
  | { kind: 'draining'; drainId: string; deadline: number; holdMs: number }
  | { kind: 'held'; drainId: string; expiresAt: number };

export type DrainAcquisition =
  | { ok: true; status: AgentRunDrainStatus }
  | { ok: false; reason: 'busy' | 'retired'; status: AgentRunDrainStatus };

/** How many finished/released client drain ids are remembered as retired. */
const RETIRED_DRAIN_IDS_MAX = 256;

export class RunAdmission {
  private state: DrainState = { kind: 'open' };
  private readonly inflight = new Set<string>();
  private readonly tracked = new Set<string>();
  private lastOutcome: AgentRunDrainOutcome | null = null;
  /** Ids that were released or finished; a late or replayed acquisition with one is refused. */
  private readonly retired = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: RunAdmissionOptions) {
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 100;
    this.log = options.log ?? ((message: string): void => console.warn(message));
  }

  /** Reserve admission for one launch; false while a drain closes admission. */
  admit(runId: string): boolean {
    if (this.state.kind !== 'open') {
      return false;
    }
    this.inflight.add(runId);
    return true;
  }

  /**
   * The launch returned. A launched run stays tracked until `completion`
   * (including its post-run handling) settles; a rejected launch is released.
   */
  settle(runId: string, completion?: Promise<unknown>): void {
    if (completion) {
      this.tracked.add(runId);
      void completion
        .catch(() => undefined)
        .finally(() => {
          this.tracked.delete(runId);
          this.evaluate();
        });
    }
    this.inflight.delete(runId);
    this.evaluate();
  }

  isOpen(): boolean {
    return this.state.kind === 'open';
  }

  /** Live, finishing, and in-flight launch ids. */
  remaining(): string[] {
    return [...new Set([...this.inflight, ...this.tracked, ...this.options.liveRunIds()])].sort();
  }

  status(): AgentRunDrainStatus {
    this.evaluate();
    const state = this.state;
    return {
      state: state.kind,
      drainId: state.kind === 'open' ? null : state.drainId,
      remaining: this.remaining(),
      deadline: state.kind === 'draining' ? new Date(state.deadline).toISOString() : null,
      holdExpiresAt: state.kind === 'held' ? new Date(state.expiresAt).toISOString() : null,
      lastOutcome: this.lastOutcome,
    };
  }

  /**
   * Close admission and start waiting; refused while another drain is active.
   *
   * `requestedId` is the operator's own acquisition token: re-acquiring with
   * the active drain's id is an idempotent retry, and an id that was already
   * released (possibly before this request arrived, after a lost response)
   * or finished is refused so a delayed acquisition cannot close admission
   * behind its operator's back.
   */
  acquire(timeoutMs: number, holdMs: number, requestedId?: string): DrainAcquisition {
    this.evaluate();
    if (requestedId !== undefined && this.retired.has(requestedId)) {
      return { ok: false, reason: 'retired', status: this.status() };
    }
    if (this.state.kind !== 'open') {
      if (requestedId !== undefined && this.state.drainId === requestedId) {
        return { ok: true, status: this.status() };
      }
      return { ok: false, reason: 'busy', status: this.status() };
    }
    const drainId = requestedId ?? `drain_${randomBytes(16).toString('hex')}`;
    // Close first; every later observation sees every admitted launch.
    this.state = { kind: 'draining', drainId, deadline: this.now() + timeoutMs, holdMs };
    this.evaluate();
    this.schedule();
    return { ok: true, status: this.status() };
  }

  /**
   * Reopen admission (operator `--release`, a failed restart, or a waiting
   * operator that gave up). With a drain id, only that drain is released.
   */
  release(drainId?: string): AgentRunDrainStatus {
    const state = this.state;
    if (state.kind !== 'open' && (drainId === undefined || state.drainId === drainId)) {
      this.finish(state.drainId, 'released');
    } else if (drainId !== undefined) {
      // Releasing an id that is not active (its acquisition may still be in
      // flight): retire it so that acquisition cannot land afterwards.
      this.retire(drainId);
    }
    return this.status();
  }

  /** Stop timers (daemon shutdown). Admission stays as it is. */
  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private retire(drainId: string): void {
    this.retired.delete(drainId);
    this.retired.add(drainId);
    while (this.retired.size > RETIRED_DRAIN_IDS_MAX) {
      const oldest = this.retired.values().next().value as string;
      this.retired.delete(oldest);
    }
  }

  private finish(drainId: string, result: AgentRunDrainOutcome['result']): void {
    this.retire(drainId);
    this.lastOutcome = { drainId, result, remaining: this.remaining(), at: new Date(this.now()).toISOString() };
    this.state = { kind: 'open' };
    this.dispose();
    this.log(`agent-deck drain ${drainId}: ${result}; run admission reopened`);
  }

  private evaluate(): void {
    const state = this.state;
    if (state.kind === 'draining') {
      if (this.remaining().length === 0) {
        this.state = { kind: 'held', drainId: state.drainId, expiresAt: this.now() + state.holdMs };
        this.schedule();
      } else if (this.now() >= state.deadline) {
        this.finish(state.drainId, 'timeout');
      }
    } else if (state.kind === 'held' && this.now() >= state.expiresAt) {
      this.finish(state.drainId, 'hold_expired');
    }
  }

  private schedule(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => this.evaluate(), this.pollMs);
    this.timer.unref?.();
  }
}
