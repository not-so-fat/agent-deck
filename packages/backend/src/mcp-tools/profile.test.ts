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
    // create_dashboard_access_url rides the runtime tier: a no-argument
    // read-shaped mint that stays denied unless the single-owner opt-in and
    // an eligible local session both hold at call time.
    expect(names.length).toBeLessThanOrEqual(16);
    expect(names).toContain('create_dashboard_access_url');
    expect(names).toContain('get_card_usage_events');
    expect(names).toContain('bind_workspace');
    expect(names).toContain('switch_deck');
    expect(names).toContain('call_service_tool');
    expect(names).not.toContain('manage_deck_card');
    expect(names).not.toContain('create_deck');
  });

  it('standard includes editing tools but no elevation tools', () => {
    const names = listToolNamesForProfile('standard');
    expect(names).toContain('manage_deck_card');
    expect(names).toContain('list_collection');
    expect(names).toContain('create_deck');
    expect(names).not.toContain('request_admin_elevation');
    expect(names).not.toContain('exit_admin_mode');
    expect(names).not.toContain('delete_service');
    expect(names).not.toContain('delete_playbook');
    expect(names).not.toContain('add_service_to_bound_deck');
    expect(names).not.toContain('list_playbooks');
    // NOT-304: get_card_usage_events rides the runtime tier;
    // create_dashboard_access_url follows.
    expect(names).toContain('get_card_usage_events');
    expect(names).toContain('create_dashboard_access_url');
    // NOT-1428: the three admin-only key tools ride the editing tier;
    // they stay denied to every non-admin session at call time.
    expect(names).toContain('issue_key');
    expect(names).toContain('revoke_key');
    expect(names).toContain('list_keys');
    expect(names.length).toBeLessThanOrEqual(26);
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
