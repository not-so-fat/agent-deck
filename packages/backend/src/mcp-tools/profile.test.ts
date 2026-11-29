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
    // NOT-539: start_run / get_run / cancel_run ride the runtime tier (15-17)
    // so a Dealer-launched agent can delegate host-local runs through MCP.
    // run_with_credentials rides the runtime tier (18): like start_run it
    // executes host-side, but each call needs a fresh owner approval.
    // create_dashboard_access_url rides the runtime tier (19): a no-argument
    // read-shaped mint that stays denied unless the single-owner opt-in and
    // an eligible local session both hold at call time.
    expect(names.length).toBeLessThanOrEqual(19);
    expect(names).toEqual(expect.arrayContaining(['start_run', 'get_run', 'cancel_run']));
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
    // NOT-304: get_card_usage_events rides the runtime tier, so standard
    // grows from 20 to 21 with it; NOT-539's three run tools take it to 24;
    // run_with_credentials takes it to 25; create_dashboard_access_url to 26.
    expect(names).toContain('get_card_usage_events');
    expect(names).toContain('create_dashboard_access_url');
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
