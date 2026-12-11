/**
 * 組合模式的葉子不自己起 stdio MCP（#3964）：mcp 那一列拿組合模式固定的那一份介面（`compositionMcpInterface`），宣告了 `sandbox`
 * 的 stdio 列只向宿主送名字；沒有宿主門面時不連線，不退回在葉子的行程裡直接起。server 是一支一起來就寫標記檔的 node，量的是有沒有起過。
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MCP_HOST_BRIDGE_SERVICE, mcpConfigSchema, mountServer } from '@nexus/plugin-mcp';
import type { HostCaller, McpHostInterfaces } from '@nexus/plugin-mcp';
import type { ToolThread } from '@nexus/tools';
import { afterEach, describe, expect, it } from 'vitest';

import { compositionMcpInterface } from './composition-mcp-bridge.js';
import { MCP_HOST_INTERFACE_NAMES } from './kernel-tree.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandboxedRow(): { config: ReturnType<typeof mcpConfigSchema.parse>; marker: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nx-leaf-mcp-'));
  dirs.push(dir);
  const marker = join(dir, 'started');
  const config = mcpConfigSchema.parse({
    serverName: 'docs',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
      sandbox: { readable: [dir] },
    },
  });
  return { config, marker };
}

function leafThread(bridge: HostCaller | undefined): { thread: ToolThread; warnings: string[] } {
  const warnings: string[] = [];
  const thread: ToolThread = {
    services: { get: (name: string) => (name === MCP_HOST_BRIDGE_SERVICE ? bridge : undefined) },
    register: () => () => {},
    gate: () => () => {},
    admit: () => () => {},
    section: () => () => {},
    onDispose: () => {},
    logger: {
      warn(message) {
        warnings.push(message);
      },
    },
    shared: {},
  };
  return { thread, warnings };
}

const leafInterfaces = Object.fromEntries(
  MCP_HOST_INTERFACE_NAMES.map((name) => [
    name,
    { forThread: () => Promise.resolve(compositionMcpInterface(name)) },
  ]),
) as McpHostInterfaces;

describe('組合模式的葉子：宣告了 sandbox 的 stdio 列', () => {
  it('有宿主門面：只向宿主 open 一份名字，葉子的行程裡沒起 server', async () => {
    const { config, marker } = sandboxedRow();
    const opened: unknown[] = [];
    const bridge: HostCaller = {
      call(_service, method, payload) {
        if (method === 'open') opened.push(payload);
        return Promise.reject(new Error('假宿主不連線'));
      },
      onReady: () => () => undefined,
    };
    const { thread } = leafThread(bridge);
    await mountServer(thread, config, leafInterfaces);
    expect(existsSync(marker)).toBe(false);
    expect(opened).toEqual([{ server: { serverName: 'docs' }, elicitation: false }]);
  });

  it('沒有宿主門面：不連線、交出警告，不退回在葉子的行程裡直接起', async () => {
    const { config, marker } = sandboxedRow();
    const { thread, warnings } = leafThread(undefined);
    await mountServer(thread, config, leafInterfaces);
    expect(existsSync(marker)).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('這一列的沙箱與守衛由宿主包，沒有宿主門面就不連線');
  });
});
