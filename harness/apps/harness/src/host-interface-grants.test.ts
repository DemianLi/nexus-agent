import { describe, expect, it } from 'vitest';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
} from '@nexus/tools';
import { manifest as mcpManifest } from '@nexus/plugin-mcp';
import { kernelManifestOf, MCP_HOST_INTERFACE_NAMES } from './kernel-tree.js';
import { DEFAULT_THREAD_SERVICE_GRANTS, deniedThreadServices } from './thread-service-grants.js';

const FIVE = [
  MCP_POOL_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_CREDENTIALS_SERVICE,
  MCP_SANDBOX_SERVICE,
  MCP_GUARD_SERVICE,
];

describe('mcp 的五個宿主介面不再經 thread.services（#3624）', () => {
  it('授權表上 mcp 那一列沒有這五個，一個都讀不到', () => {
    const granted = DEFAULT_THREAD_SERVICE_GRANTS.get('@nexus/plugin-mcp') ?? [];
    for (const name of FIVE) expect(granted).not.toContain(name);
    expect(deniedThreadServices(DEFAULT_THREAD_SERVICE_GRANTS, '@nexus/plugin-mcp', FIVE)).toEqual(
      FIVE,
    );
  });

  it('mcp 的 manifest 宣告的 provider: host 介面，正好是內核宿主服務表上的那五個', () => {
    const declared = mcpManifest.consumes
      .filter((consume) => consume.provider === 'host')
      .map((consume) => consume.token);
    expect(declared.sort()).toEqual([...FIVE].sort());
    expect([...MCP_HOST_INTERFACE_NAMES].sort()).toEqual([...FIVE].sort());
  });

  it('送進內核的 manifest 帶 provider: host（Rust 的授權靠它判有沒有宣告）', () => {
    const inject = kernelManifestOf(mcpManifest).inject;
    for (const name of FIVE) {
      expect(inject.find((one) => one.service === name)).toMatchObject({ provider: 'host' });
    }
    expect(inject.find((one) => one.service === 'tools')?.provider).toBeUndefined();
  });
});
