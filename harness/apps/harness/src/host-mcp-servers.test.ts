import { describe, expect, it } from 'vitest';

import { hostMcpServers, mcpServerConfigs } from './host-mcp-servers.js';
import type { ConfigEntry } from './plugin-config.js';

const MCP = '@nexus/plugin-mcp';

const http = (serverName: string, extra: object = {}) => ({
  serverName,
  connection: { transport: 'http', url: `https://${serverName}.test/mcp`, ...extra },
});

describe('mcpServerConfigs', () => {
  it('只取沒停用、設定驗得過的 MCP 列，照清單順序；別的插件不看', () => {
    const entries: ConfigEntry[] = [
      { name: MCP, config: http('a') },
      { name: '@nexus/plugin-other', config: http('other') },
      { name: MCP, config: http('off'), disabled: true },
      {
        name: MCP,
        config: { serverName: 'bad name!', connection: { transport: 'http', url: 'x' } },
      },
      { name: MCP },
      { name: MCP, config: http('b'), disabled: false },
    ];
    expect(mcpServerConfigs(entries).map((config) => config.serverName)).toEqual(['a', 'b']);
  });
});

describe('hostMcpServers', () => {
  const [web, plain, boxed, relative, dupe] = mcpServerConfigs([
    {
      name: MCP,
      config: http('web', {
        headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' }, 'X-Team': 'a' },
      }),
    },
    {
      name: MCP,
      config: {
        serverName: 'plain',
        connection: {
          transport: 'stdio',
          command: '/bin/echo',
          env: { TOKEN: { credential: 'T' }, MODE: 'x' },
        },
      },
    },
    {
      name: MCP,
      config: {
        serverName: 'boxed',
        connection: { transport: 'stdio', command: '/bin/echo', sandbox: { readable: ['/data'] } },
      },
    },
    {
      name: MCP,
      config: {
        serverName: 'relative',
        connection: { transport: 'stdio', command: './bin/run', cwd: 'srv' },
      },
    },
    { name: MCP, config: http('web', { url: 'https://second.test/mcp' }) },
  ]);

  it('http：網址與 headers 原樣，憑證引用不代入；不包裝；預設欄位帶齊', () => {
    const table = hostMcpServers([web!], '/work');
    expect(table['web']).toEqual({
      server: {
        serverName: 'web',
        toolCallTimeoutMs: web!.toolCallTimeoutMs,
        livenessTimeoutMs: web!.livenessTimeoutMs,
        failOnStartupError: false,
        maxInstructionBytes: web!.maxInstructionBytes,
        reconnect: web!.reconnect,
        elicitation: true,
        connection: {
          transport: 'http',
          url: 'https://web.test/mcp',
          headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' }, 'X-Team': 'a' },
        },
      },
    });
  });

  it('stdio：env 的憑證引用留著；沒宣告 sandbox 標 guard，宣告了標 sandbox（範本裡不帶 sandbox）', () => {
    const table = hostMcpServers([plain!, boxed!], '/work');
    expect(table['plain']?.wrap).toBe('guard');
    expect(table['plain']?.server['connection']).toEqual({
      transport: 'stdio',
      command: '/bin/echo',
      args: [],
      env: { TOKEN: { credential: 'T' }, MODE: 'x' },
    });
    expect(table['boxed']?.wrap).toBe('sandbox');
    expect(table['boxed']?.server['connection']).toEqual({
      transport: 'stdio',
      command: '/bin/echo',
      args: [],
      env: {},
    });
  });

  it('stdio 相對的 command 與 cwd 照啟動器的 cwd 解成絕對（宿主的工作目錄不同）', () => {
    const connection = hostMcpServers([relative!], '/work')['relative']?.server['connection'];
    expect(connection).toMatchObject({ command: '/work/srv/bin/run', cwd: '/work/srv' });
  });

  it('同名的列只留第一列', () => {
    const table = hostMcpServers([web!, dupe!], '/work');
    expect(Object.keys(table)).toEqual(['web']);
    expect(table['web']?.server['connection']).toMatchObject({ url: 'https://web.test/mcp' });
  });
});
