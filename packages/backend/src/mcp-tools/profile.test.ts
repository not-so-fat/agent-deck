import { describe, expect, it } from 'vitest';
import { profileIncludes, resolveMcpToolProfile } from './profile';
import { listToolNamesForProfile } from './register';

describe('resolveMcpToolProfile', () => {
  it('defaults to standard', () => {
    expect(resolveMcpToolProfile(undefined)).toBe('standard');
    expect(resolveMcpToolProfile('')).toBe('standard');
  });

  it('accepts known profiles', () => {
    expect(resolveMcpToolProfile('runtime')).toBe('runtime');
    expect(resolveMcpToolProfile('legacy')).toBe('legacy');
  });

  it('falls back on unknown values (including removed extended)', () => {
    expect(resolveMcpToolProfile('kitchen-sink')).toBe('standard');
    expect(resolveMcpToolProfile('extended')).toBe('standard');
    expect(resolveMcpToolProfile('full')).toBe('standard');
  });
});

describe('tool tiers by profile', () => {
  it('runtime stays under the recommended budget', () => {
    const names = listToolNamesForProfile('runtime');
    // NOT-209: request-only switch_deck is the 13th runtime tool — safe for the
    // minimal tier (creates a pending request, commits nothing).
    // NOT-304: get_card_usage_events is the 14th runtime tool — a read-only,
    // bound-deck-scoped usage read for the coordinator, no dashboard auth.
    // NOT-1313: start_run / get_run / cancel_run are retired (fleet
    // execution lives on Runner nodes); runtime now holds 16 tools.
    // run_with_credentials rides the runtime tier: it executes host-side,
    // but each call needs a fresh owner approval.
    // create_dashboard_access_url rides the runtime tier: a no-argument
    // read-shaped mint that stays denied unless the single-owner opt-in and
    // an eligible local session both hold at call time.
    expect(names.length).toBeLessThanOrEqual(16);
    expect(names).not.toContain('start_run');
    expect(names).not.toContain('get_run');
    expect(names).not.toContain('cancel_run');
    expect(names).toContain('run_with_credentials');
    expect(names).toContain('create_dashboard_access_url');
    expect(names).toContain('get_card_usage_events');
    expect(names).toContain('bind_workspace');
    expect(names).toContain('switch_deck');
    expect(names).toContain('call_service_tool');
    expect(names).not.toContain('manage_deck_card');
    expect(names).not.toContain('create_deck');
  });

  it('standard includes admin elevation tools and editing tools', () => {
    const names = listToolNamesForProfile('standard');
    expect(names).toContain('manage_deck_card');
    expect(names).toContain('list_collection');
    expect(names).toContain('create_deck');
    expect(names).toContain('request_admin_elevation');
    expect(names).toContain('exit_admin_mode');
    expect(names).not.toContain('delete_service');
    expect(names).not.toContain('delete_playbook');
    expect(names).not.toContain('add_service_to_bound_deck');
    expect(names).not.toContain('list_playbooks');
    // NOT-304: get_card_usage_events rides the runtime tier;
    // run_with_credentials and create_dashboard_access_url follow.
    // NOT-1313 retired the three run tools, so standard holds 23.
    expect(names).toContain('get_card_usage_events');
    expect(names).toContain('create_dashboard_access_url');
    expect(names.length).toBeLessThanOrEqual(23);
  });

  it('legacy adds deprecated aliases', () => {
    const names = listToolNamesForProfile('legacy');
    expect(names).toContain('add_service_to_bound_deck');
    expect(names).toContain('list_bound_deck_services');
    expect(names.length).toBeGreaterThan(listToolNamesForProfile('standard').length);
  });

  it('profileIncludes matches tier rules', () => {
    expect(profileIncludes('runtime', 'runtime')).toBe(true);
    expect(profileIncludes('runtime', 'editing')).toBe(false);
    expect(profileIncludes('standard', 'editing')).toBe(true);
    expect(profileIncludes('standard', 'legacy')).toBe(false);
    expect(profileIncludes('legacy', 'legacy')).toBe(true);
  });
});
