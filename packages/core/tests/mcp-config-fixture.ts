import type { McpCapabilityConfig } from '../src/index.js';

export const token = 'external-bearer-v3';
export const endpoint = 'https://mcp.example.test/rpc?customer=test';

export function capability(url = endpoint, overrides: Partial<McpCapabilityConfig> = {}): McpCapabilityConfig {
  return { name: 'remote-pack', transport: { type: 'streamable-http', url }, ...overrides };
}
