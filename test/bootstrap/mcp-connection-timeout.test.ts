// T23 (P2): MCP connection timeout is configurable and background — round4 §5-P2

import { describe, it, expect } from 'vitest';
import { ConfigSchema } from '../../src/bootstrap/config';

describe('T23: mcp.connectionTimeoutMs', () => {
  it('defaults to 10s (was a hardcoded 30s on the critical path)', () => {
    const config = ConfigSchema.parse({});
    expect(config.mcp.connectionTimeoutMs).toBe(10_000);
  });

  it('can be overridden per deployment', () => {
    const config = ConfigSchema.parse({ mcp: { connectionTimeoutMs: 60_000 } });
    expect(config.mcp.connectionTimeoutMs).toBe(60_000);
  });

  it('rejects non-positive or oversized values', () => {
    expect(() => ConfigSchema.parse({ mcp: { connectionTimeoutMs: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ mcp: { connectionTimeoutMs: -5 } })).toThrow();
    expect(() => ConfigSchema.parse({ mcp: { connectionTimeoutMs: 999_999 } })).toThrow();
  });
});
