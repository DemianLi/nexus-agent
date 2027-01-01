import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { mcpApprovalSchema, mcpConfigSchema } from '@nexus/plugin-mcp';
import { describe, expect, it, vi } from 'vitest';

import {
  configuredMcpServers,
  hostListedEntries,
  hostMcpApprovals,
  hostMcpServers,
  writeMcpApprovalFile,
} from './host-mcp-servers.js';
import type { ConfigEntry } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const disk = vi.hoisted(() => ({
  written: [] as string[],
  failWith: undefined as Error | undefined,
}));

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync: (...[path, data, options]: Parameters<typeof fs.writeFileSync>) => {
      disk.written.push(String(path));
      if (disk.failWith === undefined) {
        fs.writeFileSync(path, data, options);
        return;
      }
      fs.writeFileSync(path, String(data).slice(0, 1), options);
      throw disk.failWith;
    },
  };
});

const MCP = '@nexus/plugin-mcp';

const http = (serverName: string, extra: object = {}) => ({
  serverName,
  connection: { transport: 'http', url: `https://${serverName}.test/mcp`, ...extra },
});

it('設定裡有哪幾台：沒停用的都算，設定驗不過、掛不上的也是', () => {
  const rows: ConfigEntry[] = [
    { name: MCP, config: http('docs') },
    { name: MCP, config: { serverName: 'broken', typo: 1 } },
    { name: MCP, config: http('off'), disabled: true },
    { name: '@nexus/plugin-echo', config: http('other') },
  ];
  expect([...configuredMcpServers(rows)]).toEqual(['docs', 'broken']);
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

  it('暫存名帶寫它的行程的 pid：兩個行程寫同一份設定不共用暫存檔（#4261）', () => {
    const home = temps.tempDir('mcp-approval-');
    const approvals = { docs: { default: 'allow', exempt: [] } } as const;
    const pid = vi.spyOn(process, 'pid', 'get');
    disk.written.length = 0;
    try {
      pid.mockReturnValue(111);
      const file = writeMcpApprovalFile(home, approvals);
      pid.mockReturnValue(222);
      writeMcpApprovalFile(home, approvals);
      expect(disk.written).toEqual([`${file}.111.tmp`, `${file}.222.tmp`]);
    } finally {
      pid.mockRestore();
    }
  });

  it('改名失敗：丟帶檔名的錯，不留暫存檔（#4261）', () => {
    const home = temps.tempDir('mcp-approval-');
    const approvals = { docs: { default: 'ask', exempt: [] } } as const;
    const file = writeMcpApprovalFile(home, approvals);
    rmSync(file);
    mkdirSync(file);
    expect(() => writeMcpApprovalFile(home, approvals)).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(`^寫不了 MCP 核准檔 ${file}：.*EISDIR`) as unknown,
        cause: expect.objectContaining({ code: 'EISDIR' }) as unknown,
      }),
    );
    expect(readdirSync(home)).toEqual([basename(file)]);
  });

  it('寫到一半磁碟滿：丟帶檔名的錯，寫了一半的暫存檔不留（#4261）', () => {
    const home = temps.tempDir('mcp-approval-');
    const full = new Error('ENOSPC: no space left on device, write');
    disk.failWith = full;
    try {
      expect(() => writeMcpApprovalFile(home, {})).toThrow(
        expect.objectContaining({
          message: expect.stringMatching(
            `^寫不了 MCP 核准檔 ${home}/mcp-approval-[0-9a-f]{64}\\.json：.*ENOSPC`,
          ) as unknown,
          cause: full,
        }),
      );
    } finally {
      disk.failWith = undefined;
    }
    expect(readdirSync(home)).toEqual([]);
  });

  it('暫存檔還沒建出來就失敗：丟的是寫檔的錯，不是清理的錯（#4261）', () => {
    const home = join(temps.tempDir('mcp-approval-'), 'missing');
    expect(() => writeMcpApprovalFile(home, {})).toThrow(
      expect.objectContaining({
        message: expect.stringMatching('^寫不了 MCP 核准檔 .*ENOENT.*open') as unknown,
      }),
    );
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

describe('hostMcpApprovals 的 repeatable', () => {
  const settingsOf = (...rows: object[]) =>
    hostMcpApprovals(rows.map((row) => ({ name: MCP, config: { ...http('s'), ...row } })))['s'];

  it('外掛收得下的照寫的，approval 是 allow 也一樣；沒標或收不下的沒有這一格', () => {
    for (const repeatable of [
      undefined,
      [],
      ['get'],
      ['get', 'put'],
      null,
      'get',
      ['get', 7],
      ['get', ''],
      { 0: 'get', length: 1 },
    ]) {
      for (const approval of [{ default: 'allow' }, { default: 'ask' }]) {
        const row = { approval, ...(repeatable !== undefined && { repeatable }) };
        const parsed = mcpConfigSchema.safeParse({ ...http('s'), ...row });
        const marked = parsed.success ? (parsed.data.repeatable ?? []) : [];
        expect(settingsOf(row), JSON.stringify(row)).toEqual({
          default: approval.default,
          exempt: [],
          ...(marked.length > 0 && { repeatable: marked }),
        });
      }
    }
  });

  it('跟 approval 各算各的：approval 寫壞不影響這一格，反過來也是', () => {
    expect(settingsOf({ approval: 'x', repeatable: ['get'] })).toEqual({
      default: 'ask',
      exempt: [],
      repeatable: ['get'],
    });
    expect(settingsOf({ approval: { exempt: ['put'] }, repeatable: 'get' })).toEqual({
      default: 'ask',
      exempt: ['put'],
    });
  });

  it('同名的列取每一列都標的，停用的列不算', () => {
    expect(settingsOf({ repeatable: ['get', 'put'] }, { repeatable: ['put', 'del'] })).toEqual({
      default: 'ask',
      exempt: [],
      repeatable: ['put'],
    });
    for (const other of [{}, { repeatable: 'get' }, { repeatable: ['put'] }]) {
      expect(settingsOf({ repeatable: ['get'] }, other)).not.toHaveProperty('repeatable');
      expect(settingsOf(other, { repeatable: ['get'] })).not.toHaveProperty('repeatable');
    }
    expect(
      hostMcpApprovals([
        { name: MCP, config: { ...http('s'), repeatable: ['get'] } },
        { name: MCP, config: http('s'), disabled: true },
      ])['s'],
    ).toMatchObject({ repeatable: ['get'] });
  });

  it('有落單代理對的名字不寫進設定', () => {
    expect(settingsOf({ repeatable: ['get\ud800', 'put'] })).toMatchObject({
      repeatable: ['put'],
    });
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

  it('http：設定原樣搬（不驗、不補預設，交給宿主），憑證引用不代入；approval 與 repeatable 拿掉；不包裝', () => {
    const config = {
      ...http('web', {
        headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' }, 'X-Team': 'a' },
      }),
      toolCallTimeoutMs: 5000,
      elicitation: false,
      approval: { default: 'allow' },
      repeatable: ['get'],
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

describe('hostListedEntries', () => {
  const entry = (id: string, config: Record<string, unknown>, extra = {}): ConfigEntry => ({
    id,
    name: MCP,
    config,
    ...extra,
  });

  it('只收沒停用、serverName 是字串的 MCP 列，同名取第一列', () => {
    const listed = hostListedEntries([
      { id: 'other', name: 'x', config: { serverName: 'notes' } },
      entry('off', { serverName: 'notes' }, { disabled: true }),
      { id: 'bare', name: MCP },
      entry('number', { serverName: 1 }),
      entry('first', { serverName: 'notes' }),
      entry('second', { serverName: 'notes' }),
    ]);
    expect([...listed].map(([name, row]) => [name, row.id])).toEqual([['notes', 'first']]);
  });
});
