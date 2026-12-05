import { describe, it, expect } from 'vitest';
import { brandingDomainsFromUrl } from './icon-resolver';

describe('brandingDomainsFromUrl', () => {
  it('strips mcp/api prefixes and adds registrable domain', () => {
    expect(brandingDomainsFromUrl('https://mcp.notion.com/mcp')).toEqual(
      expect.arrayContaining(['mcp.notion.com', 'notion.com']),
    );
  });

  it('maps github copilot host to github.com', () => {
    expect(brandingDomainsFromUrl('https://api.githubcopilot.com/mcp/')).toContain('github.com');
  });

  it('returns empty for local MCP URLs', () => {
    expect(brandingDomainsFromUrl('local://Memory')).toEqual([]);
  });

  it('returns empty for IPv4, IPv6, and loopback hosts (NOT-761)', () => {
    expect(brandingDomainsFromUrl('https://192.168.0.4/mcp')).toEqual([]);
    expect(brandingDomainsFromUrl('http://127.0.0.1:8080/mcp')).toEqual([]);
    expect(brandingDomainsFromUrl('http://[::1]/mcp')).toEqual([]);
    expect(brandingDomainsFromUrl('http://localhost/mcp')).toEqual([]);
    expect(brandingDomainsFromUrl('http://tenant.localhost/mcp')).toEqual([]);
  });
});
