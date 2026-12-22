import { closeSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { mcpApprovalSchema } from '@nexus/plugin-mcp';
import { describe, expect, it } from 'vitest';

import { hostMcpApprovals, hostMcpServers, writeMcpApprovalFile } from './host-mcp-servers.js';
import type { ConfigEntry } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const MCP = '@nexus/plugin-mcp';

const http = (serverName: string, extra: object = {}) => ({
  serverName,
  connection: { transport: 'http', url: `https://${serverName}.test/mcp`, ...extra },
});

describe('writeMcpApprovalFile', () => {
  it('同名檔已經在時換掉整份，不就地改寫：開著舊檔的讀者讀不到半份（#4261）', () => {
    const home = temps.tempDir('mcp-approval-');
    const approvals = { docs: { default: 'ask', exempt: [] } } as const;
    const file = writeMcpApprovalFile(home, approvals);
    const content = readFileSync(file, 'utf8');
    writeFileSync(file, 'sentinel');
    const reader = openSync(file, 'r');
    try {
      const before = statSync(file).ino;
      expect(writeMcpApprovalFile(home, approvals)).toBe(file);
      expect(readFileSync(reader, 'utf8')).toBe('sentinel');
      expect(readFileSync(file, 'utf8')).toBe(content);
      expect(statSync(file).ino).not.toBe(before);
    } finally {
      closeSync(reader);
    }
  });

  it('暫存名是每個行程自己的：不寫到沒帶 pid 的共用名字上（#4261）', () => {
    const home = temps.tempDir('mcp-approval-');
    const approvals = { docs: { default: 'allow', exempt: [] } } as const;
    const shared = `${writeMcpApprovalFile(home, approvals)}.tmp`;
    writeFileSync(shared, 'another launch');
    writeMcpApprovalFile(home, approvals);
    expect(readFileSync(shared, 'utf8')).toBe('another launch');
  });
});

describe('hostMcpApprovals', () => {
  const approvalsOf = (...approvals: unknown[]) =>
    hostMcpApprovals(
      approvals.map((approval) => ({
        name: MCP,
        config: { ...http('s'), ...(approval !== undefined && { approval }) },
      })),
    )['s'];
  const askAll = { default: 'ask', exempt: [] };

  it('外掛收得下的照寫的；收不下的整格當 ask、沒有豁免', () => {
    for (const written of [
      undefined,
      {},
      { default: 'allow' },
      { default: 'ask', exempt: ['get'] },
      { exempt: [] },
      { default: 'never' },
      { default: 'never', exempt: ['get'] },
      null,
      { default: 'allow', exempt: ['get'] },
      { default: 'allow', exempt: [] },
      { default: 'allow', extra: 1 },
      { exempt: 'get' },
      { exempt: ['get', 7] },
      { exempt: [''] },
      'allow',
      [],
    ]) {
      const parsed = mcpApprovalSchema.safeParse(written ?? {});
      const expected = parsed.success
        ? { default: parsed.data.default, exempt: parsed.data.exempt ?? [] }
        : askAll;
      expect(approvalsOf(written), JSON.stringify(written)).toEqual(expected);
    }
  });

  it('有落單代理對的名字不寫進設定：組合行程解不開整份，每條對話都起不來', () => {
    const bad = 'get\ud800';
    expect(approvalsOf({ exempt: [bad, 'put'] })).toEqual({ default: 'ask', exempt: ['put'] });
    expect(
      hostMcpApprovals([
        { name: MCP, config: http('s') },
        { name: MCP, config: http(bad) },
      ]),
    ).toEqual({ s: askAll });
  });

  it('同名的列取最嚴的，停用的列不算', () => {
    const allow = { default: 'allow' };
    expect(approvalsOf(allow, {})).toEqual(askAll);
    expect(approvalsOf({}, allow)).toEqual(askAll);
    expect(approvalsOf(allow, { exempt: ['get'] })).toEqual({ default: 'ask', exempt: ['get'] });
    expect(approvalsOf({ exempt: ['get'] }, allow)).toEqual({ default: 'ask', exempt: ['get'] });
    expect(approvalsOf({ exempt: ['get', 'put'] }, { exempt: ['put'] })).toEqual({
      default: 'ask',
      exempt: ['put'],
    });
    expect(
      hostMcpApprovals([
        { name: MCP, config: { ...http('s'), approval: allow } },
        { name: MCP, config: http('s'), disabled: true },
      ])['s'],
    ).toEqual({ default: 'allow', exempt: [] });
  });
});

describe('hostMcpServers', () => {
  it('只取沒停用、config 是物件且 serverName 是字串的 MCP 列，照清單順序；別的插件不看', () => {
    const entries: ConfigEntry[] = [
      { name: MCP, config: http('a') },
      { name: '@nexus/plugin-other', config: http('other') },
      { name: MCP, config: http('off'), disabled: true },
      { name: MCP, config: { connection: { transport: 'http', url: 'x' } } },
      { name: MCP, config: 'not-an-object' as never },
      { name: MCP },
      { name: MCP, config: http('b'), disabled: false },
    ];
    expect(Object.keys(hostMcpServers(entries, '/work'))).toEqual(['a', 'b']);
  });

  it('http：設定原樣搬（不驗、不補預設，交給宿主），憑證引用不代入；approval 拿掉；不包裝', () => {
    const config = {
      ...http('web', {
        headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' }, 'X-Team': 'a' },
      }),
      toolCallTimeoutMs: 5000,
      elicitation: false,
      approval: { default: 'allow' },
      typo: 1,
    };
    expect(hostMcpServers([{ name: MCP, config }], '/work')['web']).toEqual({
      server: {
        serverName: 'web',
        toolCallTimeoutMs: 5000,
        elicitation: false,
        typo: 1,
        connection: {
          transport: 'http',
          url: 'https://web.test/mcp',
          headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' }, 'X-Team': 'a' },
        },
      },
    });
  });

  it('stdio：env 的憑證引用留著；沒宣告 sandbox 標 guard，宣告了標 sandbox（範本裡不帶 sandbox，讀寫根另外放在列上）', () => {
    const table = hostMcpServers(
      [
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
            connection: {
              transport: 'stdio',
              command: '/bin/echo',
              sandbox: { readable: ['/data'] },
            },
          },
        },
      ],
      '/work',
    );
    expect(table['plain']).toEqual({
      server: {
        serverName: 'plain',
        connection: {
          transport: 'stdio',
          command: '/bin/echo',
          env: { TOKEN: { credential: 'T' }, MODE: 'x' },
        },
      },
      wrap: 'guard',
    });
    expect(table['boxed']).toEqual({
      server: {
        serverName: 'boxed',
        connection: { transport: 'stdio', command: '/bin/echo', env: {} },
      },
      wrap: 'sandbox',
      sandbox: { readable: ['/data'] },
    });
  });

  it('stdio 相對的 command 與 cwd 照啟動器的 cwd 解成絕對（宿主的工作目錄不同）；不是字串的原樣交宿主拒；沒寫 env 補 {}', () => {
    const table = hostMcpServers(
      [
        {
          name: MCP,
          config: {
            serverName: 'relative',
            connection: { transport: 'stdio', command: './bin/run', cwd: 'srv' },
          },
        },
        {
          name: MCP,
          config: {
            serverName: 'broken',
            connection: { transport: 'stdio', command: 5, cwd: 7, env: 'x' },
          },
        },
      ],
      '/work',
    );
    expect(table['relative']?.server['connection']).toEqual({
      transport: 'stdio',
      command: '/work/srv/bin/run',
      cwd: '/work/srv',
      env: {},
    });
    expect(table['broken']?.server['connection']).toEqual({
      transport: 'stdio',
      command: 5,
      cwd: 7,
      env: 'x',
    });
  });

  it('stdio 沒斜線的 command 照 env.PATH 找；connection 不是物件或沒寫的原樣交宿主拒', async () => {
    const bin = await temps.tempDir('host-mcp-path-');
    await writeFile(join(bin, 'only-here-mcp'), '#!/bin/sh\n', { mode: 0o755 });
    const table = hostMcpServers(
      [
        {
          name: MCP,
          config: {
            serverName: 'onpath',
            connection: { transport: 'stdio', command: 'only-here-mcp', env: { PATH: bin } },
          },
        },
        { name: MCP, config: { serverName: 'bad', connection: 'nope' } },
        { name: MCP, config: { serverName: 'none' } },
      ],
      '/work',
    );
    expect(table['onpath']?.server['connection']).toMatchObject({
      command: join(bin, 'only-here-mcp'),
    });
    expect(table['bad']).toEqual({ server: { serverName: 'bad', connection: 'nope' } });
    expect(table['none']).toEqual({ server: { serverName: 'none' } });
  });

  it('同名的列只留第一列', () => {
    const table = hostMcpServers(
      [
        { name: MCP, config: http('web') },
        { name: MCP, config: http('web', { url: 'https://second.test/mcp' }) },
      ],
      '/work',
    );
    expect(Object.keys(table)).toEqual(['web']);
    expect(table['web']?.server['connection']).toMatchObject({ url: 'https://web.test/mcp' });
  });
});
