/**
 * `connection.headers` 的名稱不合法：設定解析、自己連、連線池、走宿主四條路的訊息、日誌與 `cause` 只寫哪一台、第幾個與原因，
 * 不印名稱；對話照開，只有那一台沒有工具。
 */

import { readFileSync } from 'node:fs';
import { configToJsonSchema, createHostServicesPlugin } from '@nexus/core';
import {
  attemptsOn,
  hostHeaders,
  McpConnectionPool,
  McpUnreachableError,
  resolveCredentials,
} from '@nexus/mcp-pool';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostCaller } from './host-pool.js';
import { startModernHttp } from './http-fixtures.js';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_HOST_BRIDGE_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  mcpConfigSchema,
} from './index.js';
import { loadPlugins, mcpEntry } from './load-with-adapter.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** 每個不合法的名稱都由這兩段組成（空字串除外），輸出裡兩段都不能出現。 */
const PARTS = ['Left-part', 'Right-part'] as const;
const [LEFT, RIGHT] = PARTS;
const NAMES = [
  ['空格', `${LEFT} ${RIGHT}`],
  ['冒號', `${LEFT}:${RIGHT}`],
  ['換行', `${LEFT}\n${RIGHT}`],
  ['非 ASCII', `${LEFT}名${RIGHT}`],
  ['空字串', ''],
] as const;
const VALUES = [
  ['字串值', 'literal-value'],
  ['憑證引用', { credential: 'DOCS_TOKEN' }],
  ['空值', ''],
] as const;
const CASES = NAMES.flatMap(([kind, name]) =>
  VALUES.map(([valueKind, value]) => [kind, valueKind, name, value] as const),
);
const SECOND = 'connection.headers 第 2 個的名稱不合法：';

const row = (name: string, value: unknown, url = 'http://127.0.0.1:1/mcp', extra: object = {}) => ({
  serverName: 'srv',
  connection: {
    transport: 'http',
    url,
    headers: { 'X-One': 'one', [name]: value, 'X-Three': '3' },
  },
  approval: { default: 'allow' },
  ...extra,
});

/** 錯誤與它的 `cause` 鏈，每一層的訊息、stack 與可列舉的欄位。 */
function everything(error: unknown): string {
  const parts: string[] = [];
  for (let current = error; current !== undefined;) {
    parts.push(String(current), JSON.stringify(current) ?? '');
    if (!(current instanceof Error)) break;
    parts.push(current.stack ?? '');
    current = current.cause;
  }
  return parts.join('\n');
}

function expectHidden(text: string): void {
  for (const part of PARTS) expect(text.toLowerCase()).not.toContain(part.toLowerCase());
}

const caught = (work: () => Promise<unknown>): Promise<unknown> =>
  Promise.resolve()
    .then(work)
    .then(
      () => undefined,
      (error: unknown) => error,
    );

/** 每一條連線的路要的宿主服務，與這條路自己寫的日誌。 */
const ROUTES = {
  自己連: () => ({ services: {}, log: [] as string[] }),
  連線池: () => {
    const log: string[] = [];
    const pool = new McpConnectionPool({ log: (message) => void log.push(message) });
    cleanup.push(() => pool.close());
    return { services: { [MCP_POOL_SERVICE]: pool }, log };
  },
  走宿主: () => {
    const log: string[] = [];
    const caller: HostCaller = {
      lateMount: true,
      // 宿主不收不合法的名稱；真的宿主怎麼講由 Rust 那一側的測試守。
      call: (_service, _method, payload) => {
        log.push(JSON.stringify(payload));
        return Promise.reject(Object.assign(new Error('宿主不收'), { code: 'bad_payload' }));
      },
      onReady: () => () => undefined,
    };
    return {
      services: {
        [MCP_HOST_ROW_SERVICE]: (config: object) => config,
        [MCP_HOST_BRIDGE_SERVICE]: caller,
      },
      log,
    };
  },
};
const ROUTE_NAMES = Object.keys(ROUTES) as (keyof typeof ROUTES)[];

function onRoute(route: keyof typeof ROUTES, credential: string | undefined, ...rows: unknown[]) {
  const { services, log } = ROUTES[route]();
  const loading = loadPlugins([
    createHostServicesPlugin({
      ...services,
      [MCP_CREDENTIALS_SERVICE]: { resolve: () => credential },
    }),
    ...rows.map((config, index) => mcpEntry(config, `row-${String(index)}`)),
  ]);
  return { loading, log };
}

describe.each(ROUTE_NAMES)('%s：名稱不合法', (route) => {
  it.each(CASES)('%s，%s：警告只寫哪一台、第 2 個與原因，對話照開', async (_k, _v, name, value) => {
    // 憑證取不到也一樣：名稱先檢查，不會先因為別的錯印出它。
    for (const credential of ['credential-value', undefined]) {
      const { loading, log } = onRoute(route, credential, row(name, value));
      const { registry, dispose } = await loading;
      cleanup.push(dispose);
      const warnings = registry.logger.warnings().map(({ message }) => message);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('MCP 伺服器 "srv"');
      expect(warnings[0]).toContain(SECOND);
      // 再試也不會好，不說會再試。
      expect(warnings[0]).toContain('這一次沒有它的工具');
      expect(registry.tools.resolve('mcp__srv__embed_text')).toBeUndefined();
      expectHidden([...warnings, ...log].join('\n'));
    }
  });

  it.each(CASES)('%s，%s，failOnStartupError：照樣拋起不來那一型', async (_k, _v, name, value) => {
    const { loading, log } = onRoute(
      route,
      'credential-value',
      row(name, value, undefined, { failOnStartupError: true }),
    );
    const error = await caught(() => loading);
    expect(error).toMatchObject({ cause: expect.any(McpUnreachableError) });
    const text = everything(error);
    expect(text).toContain(SECOND);
    expectHidden([text, ...log].join('\n'));
  });
});

it.each(['自己連', '連線池'] as const)('%s：一台的名稱不合法，另一台照常有工具', async (route) => {
  const fixture = await startModernHttp();
  cleanup.push(() => fixture.close());
  const { loading } = onRoute(route, undefined, row(`${LEFT} ${RIGHT}`, 'v', fixture.url), {
    serverName: 'fine',
    connection: { transport: 'http', url: fixture.url, headers: { 'X-One': 'one' } },
  });
  const { registry, dispose } = await loading;
  cleanup.push(dispose);
  expect(registry.tools.resolve('mcp__fine__embed_text')).toBeDefined();
  expect(registry.tools.resolve('mcp__srv__embed_text')).toBeUndefined();
});

it('沒先解憑證就開連線：錯誤與 cause 也沒有名稱', async () => {
  const config = mcpConfigSchema.parse(row(`${LEFT} ${RIGHT}`, 'v'));
  const error = await caught(() => attemptsOn(config, false, new Map()).first());
  expect(everything(error)).toContain(SECOND);
  expectHidden(everything(error));
});

it('名稱合法、憑證沒有值：訊息照樣寫出名稱', async () => {
  const { loading } = onRoute('自己連', undefined, row('X-Two', { credential: 'DOCS_TOKEN' }));
  const { registry, dispose } = await loading;
  cleanup.push(dispose);
  expect(registry.logger.warnings()[0]?.message).toContain(
    'connection.headers.X-Two 引用的憑證 "DOCS_TOKEN" 沒有值',
  );
});

describe('設定解析', () => {
  const BAD_VALUES = [
    null,
    7,
    ['x'],
    {},
    { credential: '1-bad' },
    { credential: 'OK', extra: 1 },
    { credential: 'OK', prefix: 7 },
    { credential: '1-bad', extra: 1 },
  ];

  it.each(NAMES)('%s，值也不對：issue 的路徑與訊息沒有名稱，寫第 2 個', (_kind, name) => {
    for (const value of BAD_VALUES) {
      const result = mcpConfigSchema.safeParse(row(name, value));
      expect(result.success).toBe(false);
      expect(result.error?.issues).toMatchObject([
        {
          path: ['connection', 'headers'],
          message: expect.stringContaining('第 2 個的名稱不合法：'),
        },
      ]);
      expectHidden(everything(result.error));
    }
  });

  it.each(NAMES)('%s，值留空：載入失敗的訊息指名那一列、寫第 2 個，沒有名稱', async (_k, name) => {
    const { loading } = onRoute('自己連', undefined, row(name, null));
    const text = everything(await caught(() => loading));
    expect(text).toContain('row-0');
    expect(text).toContain('第 2 個的名稱不合法：');
    expectHidden(text);
  });

  it.each(NAMES)('%s，值是對的：設定照收，不讓整份設定失敗', (_kind, name) => {
    for (const [, value] of VALUES) {
      const parsed = mcpConfigSchema.parse(row(name, value));
      expect(parsed.connection).toMatchObject({ headers: { [name]: value } });
    }
  });

  it('名稱合法、值不對：路徑照樣寫出名稱', () => {
    expect(mcpConfigSchema.safeParse(row('X-Two', null)).error?.issues).toMatchObject([
      { path: ['connection', 'headers', 'X-Two'] },
    ]);
    const nested = mcpConfigSchema.safeParse(row('X-Two', { credential: '1-bad' }));
    expect(JSON.stringify(nested.error?.issues)).toContain('X-Two');
  });

  it('headers 不是物件：照樣報型別不對', () => {
    for (const headers of [null, 'text', ['x']]) {
      const { error } = mcpConfigSchema.safeParse({
        serverName: 'srv',
        connection: { transport: 'http', url: 'http://127.0.0.1:1/mcp', headers },
      });
      expect(error?.issues).toMatchObject([
        { code: 'invalid_type', path: ['connection', 'headers'] },
      ]);
    }
  });

  it('JSON Schema 照樣完整', () => {
    const { losses } = configToJsonSchema(mcpConfigSchema);
    expect(losses.filter(({ path }) => path[0] === 'connection')).toEqual([]);
  });
});

describe('純數字的名稱：JavaScript 把它們由小到大排在最前面', () => {
  const COUNTING = '（純數字的名稱由小到大算在最前面）';
  /** 連線與設定解析各自的訊息；`names` 照設定檔的順序。 */
  const messagesOf = async (names: readonly string[]): Promise<string[]> => {
    const url = 'http://127.0.0.1:1/mcp';
    const parse = (value: unknown) =>
      mcpConfigSchema.safeParse({
        serverName: 'srv',
        connection: {
          transport: 'http',
          url,
          headers: Object.fromEntries(
            names.map((name) => [name, name.startsWith(LEFT) ? value : 'v']),
          ),
        },
      });
    const error = await caught(async () => resolveCredentials(parse('v').data!, undefined));
    return [(error as Error).message, parse(null).error?.issues[0]?.message ?? ''];
  };
  const BAD = `${LEFT} ${RIGHT}`;

  it.each([
    [['X-One', BAD, '1'], 3],
    [['10', 'X-One', '2', BAD], 4],
    [[BAD, '4294967294'], 2],
  ] as const)('%j：訊息講明數法，照它數得到是第 %i 個', async (names, want) => {
    const numeric = names.filter((name) => /^[0-9]+$/u.test(name));
    const counted = [
      ...numeric.sort((a, b) => Number(a) - Number(b)),
      ...names.filter((name) => !numeric.includes(name)),
    ];
    expect(counted.indexOf(BAD) + 1).toBe(want);
    for (const message of await messagesOf(names)) {
      expect(message).toContain(`第 ${String(want)} 個${COUNTING}的名稱不合法：`);
      expectHidden(message);
    }
  });

  it.each([
    [['X-One', BAD, 'X-Three'], 2],
    // 前導零、小數、超過陣列索引的數字不會被提到前面。
    [['X-One', BAD, '01', '1.5', '4294967295'], 2],
  ] as const)('%j：沒有會被提到前面的名稱，沒有這一句', async (names, want) => {
    for (const message of await messagesOf(names)) {
      expect(message).toContain(`第 ${String(want)} 個的名稱不合法：`);
      expect(message).not.toContain('純數字');
      expectHidden(message);
    }
  });
});

describe('共用樣本 headerNames（Rust 的 mcp_header_name.rs 跑同一份）', () => {
  const sample = (
    JSON.parse(
      readFileSync(
        new URL('../../../native/sandbox-spawner/credentials-vectors.json', import.meta.url),
        'utf8',
      ),
    ) as {
      headerNames: {
        allowedCharacters: string;
        accept: string[];
        reject: string[];
        maxLength: number;
      };
    }
  ).headerNames;
  const doesNotThrow = (work: () => unknown): boolean => {
    try {
      work();
      return true;
    } catch {
      return false;
    }
  };
  const ours = (name: string) => doesNotThrow(() => hostHeaders({ [name]: 'v' }, new Map()));
  const node = (name: string) => doesNotThrow(() => new Headers([[name, 'v']]));

  it('每個字元：我們的規則、Node 的 Headers 都跟樣本一致', () => {
    for (let code = 0; code <= 0x17f; code += 1) {
      const character = String.fromCodePoint(code);
      const want = sample.allowedCharacters.includes(character);
      expect([ours(`X${character}Y`), node(`X${character}Y`)], `U+${code.toString(16)}`).toEqual([
        want,
        want,
      ]);
    }
  });

  it('整個名稱：收的與拒的都一致', () => {
    for (const name of sample.accept) expect([ours(name), node(name)], name).toEqual([true, true]);
    for (const name of sample.reject) {
      expect([ours(name), node(name)], JSON.stringify(name)).toEqual([false, false]);
    }
  });

  it('長度上限', () => {
    expect(ours('x'.repeat(sample.maxLength))).toBe(true);
    expect(ours('x'.repeat(sample.maxLength + 1))).toBe(false);
  });
});
