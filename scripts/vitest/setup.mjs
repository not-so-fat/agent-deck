/**
 * Vitest `setupFiles` entry (NOT-801, D1): runs in every worker before a
 * single test file is imported. Re-scrubs inherited overrides the fork may
 * carry and asserts the deterministic baseline, so a miswired config fails
 * here instead of letting a test touch the operator's deck.
 */
import { assertWorkerBaseline, scrubWorkerEnv } from './test-env.mjs';

scrubWorkerEnv();
assertWorkerBaseline();
