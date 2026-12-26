import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { startCliPair } from './cli-composition.js';
import type { CliPair } from './cli-composition.js';
import { hostMcpServers } from './host-mcp-servers.js';
import { hostPluginRows } from './host-plugins-file.js';
import { processLaunchEnv } from './launch-env.js';
import { mcpStdioHost } from './mcp-sandbox.js';
import { createLeafRoot } from './leaf-root.js';
import { BIN } from './kernel-composition-testkit.js';
import { startHttpPoolFixture } from './measure/mcp-pool-http-fixture.js';

const STDIO_SERVER = fileURLToPath(new URL('./measure/mcp-pool-stdio-server.ts', import.meta.url));

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function callTool(
  pair: CliPair,
  serverName: string,
  q: string,
): Promise<{ readonly text: string }> {
  let openId: number | undefined;
  const controller = new AbortController();
  const opened = new Promise<void>((resolve, reject) => {
    void pair.hostBridge
      .call('mcp/client', 'open', { server: { serverName }, elicitation: false }, {
        signal: controller.signal,
        onId: (id: number) => {
          openId = id;
        },
        onChunk: (piece: unknown) => {
          if (typeof piece === 'object' && piece !== null && 'ready' in piece) resolve();
        },
      } as never)
      .catch(reject);
  });
  await opened;
  try {
    const chunks: string[] = [];
    await pair.hostBridge.call(
      'mcp/client',
      'call',
      {
        open: openId,
        method: 'tools/call',
        params: JSON.stringify({ name: 'lookup', arguments: { q } }),
      } as never,
      { onChunk: (piece: unknown) => chunks.push(String(piece)) } as never,
    );
    return { text: chunks.join('') };
  } finally {
    controller.abort();
  }
}

describe.skipIf(BIN === undefined)(
  'CLI 的宿主：stdio 與 HTTP 的 MCP server 各叫一次工具（#3470）',
  () => {
    it('HTTP 與 stdio 都經組合行程與宿主叫得到', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'nexus-cli-mcp-'));
      dirs.push(dir);
      const http = await startHttpPoolFixture();
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '',
        HOME: dir,
        NEXUS_COMPOSITION_BIN: BIN ?? '',
      };
      await writeFile(join(dir, 'credentials.yaml'), '', { mode: 0o600 });
      const root = createLeafRoot({});
      const pair = await startCliPair({
        tree: root.tree,
        threadId: 'cli',
        env,
        hostPlugins: hostPluginRows(env, dir, processLaunchEnv(env), {
          servers: hostMcpServers(
            [
              {
                name: '@nexus/plugin-mcp',
                config: {
                  serverName: 'viaStdio',
                  connection: {
                    transport: 'stdio',
                    command: process.execPath,
                    args: ['--import', 'tsx', STDIO_SERVER, '--tag', 'stdio'],
                    env: { PATH: env.PATH ?? '' },
                  },
                },
              },
              {
                name: '@nexus/plugin-mcp',
                config: {
                  serverName: 'viaHttp',
                  connection: { transport: 'http', url: http.url },
                },
              },
            ],
            dir,
          ),
          credentials: join(dir, 'credentials.yaml'),
          stdioHost: mcpStdioHost(env, processLaunchEnv(env)),
        }),
        log: () => undefined,
        exit: () => undefined,
      });
      try {
        expect((await callTool(pair, 'viaStdio', '甲')).text).toContain('甲');
        expect((await callTool(pair, 'viaHttp', '乙')).text).toContain('查到 乙');
      } finally {
        await pair.close();
        await http.close();
        await root.dispose();
      }
    }, 120_000);
  },
);
