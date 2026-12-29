// src/transport-config.test.ts
//
// Issue #750 — Host-header allow-list derivation for DNS-rebinding protection.
// Covers the default derivation from bind address/port and the
// MCP_ALLOWED_HOSTS parsing (loopback defaults, CSV merge, `*` escape hatch).

import {
  defaultAllowedHosts,
  loadTransportConfig,
  parseAllowedHosts,
} from './transport-config.js';

describe('loadTransportConfig — maxSessions', () => {
  it.each([undefined, '', '0'])('keeps %s unbounded', (raw) => {
    expect(loadTransportConfig({ MCP_MAX_SESSIONS: raw }).maxSessions).toBe(0);
  });

  it('loads a positive session cap', () => {
    expect(loadTransportConfig({ MCP_MAX_SESSIONS: '2' }).maxSessions).toBe(2);
  });

  it.each(['-1', '1.5', 'NaN', 'Infinity', 'many'])('rejects invalid cap %s', (raw) => {
    expect(() => loadTransportConfig({ MCP_MAX_SESSIONS: raw })).toThrow('MCP_MAX_SESSIONS');
  });
});

describe('defaultAllowedHosts', () => {
  it('includes host:port and bare host plus loopback aliases for a loopback bind', () => {
    const hosts = defaultAllowedHosts('127.0.0.1', 8765);
    expect(hosts).toEqual(
      expect.arrayContaining([
        '127.0.0.1:8765',
        '127.0.0.1',
        'localhost:8765',
        'localhost',
        '[::1]:8765',
        '[::1]',
      ]),
    );
  });

  it('brackets an IPv6 bind address as it appears in the Host header', () => {
    const hosts = defaultAllowedHosts('::1', 8765);
    expect(hosts).toContain('[::1]:8765');
    expect(hosts).toContain('[::1]');
  });

  it('adds loopback aliases when bound to the wildcard address', () => {
    const hosts = defaultAllowedHosts('0.0.0.0', 8765);
    expect(hosts).toEqual(
      expect.arrayContaining(['localhost:8765', '127.0.0.1:8765']),
    );
  });

  it('does not add loopback aliases for a non-loopback bind address', () => {
    const hosts = defaultAllowedHosts('10.0.0.5', 9000);
    expect(hosts).toEqual(expect.arrayContaining(['10.0.0.5:9000', '10.0.0.5']));
    expect(hosts).not.toContain('localhost:9000');
  });
});

describe('parseAllowedHosts', () => {
  it('returns loopback defaults when unset', () => {
    const hosts = parseAllowedHosts(undefined, '127.0.0.1', 8765);
    expect(hosts).toContain('127.0.0.1:8765');
    expect(hosts).toContain('localhost:8765');
  });

  it('merges configured hosts with the derived defaults', () => {
    const hosts = parseAllowedHosts('kb.internal:8765, Proxy.Example', '127.0.0.1', 8765);
    expect(hosts).toContain('127.0.0.1:8765');
    expect(hosts).toContain('kb.internal:8765');
    // Configured entries are lowercased for case-insensitive comparison.
    expect(hosts).toContain('proxy.example');
  });

  it('deduplicates entries shared between defaults and config', () => {
    const hosts = parseAllowedHosts('localhost:8765', '127.0.0.1', 8765);
    expect(hosts.filter((h) => h === 'localhost:8765')).toHaveLength(1);
  });

  it('returns an empty list (validation disabled) for the `*` escape hatch', () => {
    expect(parseAllowedHosts('*', '127.0.0.1', 8765)).toEqual([]);
    expect(parseAllowedHosts('  *  ', '127.0.0.1', 8765)).toEqual([]);
  });
});

describe('loadTransportConfig — allowedHosts', () => {
  it('derives allowedHosts from bind address and port', () => {
    const config = loadTransportConfig({
      MCP_TRANSPORT: 'stdio',
      MCP_PORT: '9999',
      MCP_BIND_ADDR: '127.0.0.1',
    });
    expect(config.allowedHosts).toContain('127.0.0.1:9999');
    expect(config.allowedHosts).toContain('localhost:9999');
  });

  it('honors MCP_ALLOWED_HOSTS=* to disable Host validation', () => {
    const config = loadTransportConfig({
      MCP_TRANSPORT: 'stdio',
      MCP_ALLOWED_HOSTS: '*',
    });
    expect(config.allowedHosts).toEqual([]);
  });
});

describe('loadTransportConfig — whitespace backoff & CSV wildcard origins (#1352)', () => {
  it('treats whitespace-only MCP_AUTH_BACKOFF_* and MCP_MAX_SESSIONS as unset defaults instead of 0', () => {
    const config = loadTransportConfig({
      MCP_TRANSPORT: 'stdio',
      MCP_PORT: '   ',
      MCP_MAX_SESSIONS: '   ',
      MCP_AUTH_BACKOFF_THRESHOLD: '   ',
      MCP_AUTH_BACKOFF_MS: '\t ',
      MCP_AUTH_BACKOFF_MAX_ENTRIES: '  ',
    });
    expect(config.port).toBe(8765);
    expect(config.maxSessions).toBe(0);
    expect(config.authBackoff).toEqual({
      failureThreshold: 5,
      backoffMs: 30_000,
      maxEntries: 1024,
    });
  });

  it('rejects wildcard * when combined with explicit origins in MCP_ALLOWED_ORIGINS', () => {
    expect(() => loadTransportConfig({
      MCP_TRANSPORT: 'stdio',
      MCP_ALLOWED_ORIGINS: 'https://app.example.com, *',
    })).toThrow(/MCP_ALLOWED_ORIGINS='\*' is rejected/);
    expect(() => loadTransportConfig({
      MCP_TRANSPORT: 'stdio',
      MCP_ALLOWED_ORIGINS: '*,https://app.example.com',
    })).toThrow(/MCP_ALLOWED_ORIGINS='\*' is rejected/);
  });

  it('does not strip userinfo, path, query, or fragment when normalizing origins (#1516)', () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const config = loadTransportConfig({
        MCP_TRANSPORT: 'stdio',
        MCP_ALLOWED_ORIGINS: 'https://user:pass@app.example,https://app.example/evil,https://app.example?x=1,https://app.example#frag',
      });
      expect(config.allowedOrigins).toEqual([
        'https://user:pass@app.example',
        'https://app.example/evil',
        'https://app.example?x=1',
        'https://app.example#frag',
      ]);
      const warnings = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(warnings).toContain('https://user:pass@app.example');
      expect(warnings).toContain('https://app.example/evil');
      expect(warnings).toContain('https://app.example?x=1');
      expect(warnings).toContain('https://app.example#frag');
      expect(warnings).toContain('not a canonical origin');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('warns on unparseable MCP_ALLOWED_ORIGINS entries without warning on valid origins (#1529)', () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const config = loadTransportConfig({
        MCP_TRANSPORT: 'stdio',
        MCP_ALLOWED_ORIGINS: 'https://app.example/,not-an-origin',
      });
      expect(config.allowedOrigins).toEqual(['https://app.example', 'not-an-origin']);
      const warnings = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(warnings).toContain('not-an-origin');
      expect(warnings).not.toContain('https://app.example/');
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
