import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import type { McpStdioTarget } from './config.js';
import { McpConnectionPool, poolKey } from './pool.js';
import type { McpConnectionPoolOptions } from './pool.js';
import { serverConfig } from './server-config.fixture.js';
import type { ServerConfigInput } from './server-config.fixture.js';

const FIXTURE_SERVER = fileURLToPath(
  new URL('../../nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
);
const FAST = { initialDelayMs: 40, maxDelayMs: 160, maxAttempts: 5 } as const;

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** 命令列含記號的行程；不經 shell（同 `reconnect.test.ts`）。 */
function pidsOf(marker: string): number[] {
  try {
    return execFileSync('pgrep', ['-f', '--', marker])
      .toString()
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

const killAll = (pids: number[]) => {
  for (const pid of pids) {
    if (!(Number.isInteger(pid) && pid > 1))
      throw new RangeError(`不是可以送訊號的 pid：${String(pid)}`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
};

async function waitFor(check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 一份池，測試結束時關；`logged` 是池的日誌（serve 給伺服器日誌），`errors` 是寫成 error 級的那幾句。 */
function pool(extra: Pick<McpConnectionPoolOptions, 'firstAcquireWaitMs'> = {}): {
  pool: McpConnectionPool;
  logged: string[];
  errors: string[];
} {
  const logged: string[] = [];
  const errors: string[] = [];
  const created = new McpConnectionPool({
    log: (message) => logged.push(message),
    error: (message) => errors.push(message),
    ...extra,
  });
  cleanup.push(() => created.close());
  return { pool: created, logged, errors };
}

/** 一列設定，帶獨一無二的記號；`flag` 存在時 server 一啟動就退出（模擬起不來）。 */
function row(overrides: Partial<ServerConfigInput> = {}) {
  const marker = `--marker-${randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-pool-'));
  cleanup.push(() => {
    killAll(pidsOf(marker));
    rmSync(dir, { recursive: true, force: true });
  });
  const flag = join(dir, 'down');
  const options: ServerConfigInput = {
    serverName: 'srv',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', FIXTURE_SERVER, marker],
      env: { FIXTURE_EXIT_IF_FILE: flag },
    },
    reconnect: FAST,
    ...overrides,
  };
  return {
    options,
    pids: () => pidsOf(marker),
    down: () => writeFileSync(flag, ''),
    up: () => unlinkSync(flag),
  };
}

describe('同一份設定整個池一份連線', () => {
  it('同時取用共用同一次連線：同一份物件', async () => {
    const { pool: shared } = pool();
    const config = serverConfig(row().options);
    const [first, second] = await Promise.all([
      shared.acquire(config, false),
      shared.acquire(config, false),
    ]);
    expect(second.shared).toBe(first.shared);
  }, 30_000);
});

describe('池的鍵', () => {
  const base = serverConfig(row().options);

  it('只改 approval：同一份（核准宣告只管每份註冊表的閘門）', () => {
    const changed = serverConfig({ ...base, approval: { default: 'ask', exempt: ['x'] } });
    expect(poolKey(changed, true)).toBe(poolKey(base, true));
  });

  it('只改 repeatable：同一份', () => {
    const changed = serverConfig({ ...base, repeatable: ['x'] });
    expect(poolKey(changed, true)).toBe(poolKey(base, true));
  });

  it('改連線設定、改 serverName、elicitation 旗標不同：各一份', () => {
    const args = serverConfig({
      ...base,
      connection: { ...(base.connection as McpStdioTarget), args: ['--version'] },
    });
    const renamed = serverConfig({ ...base, serverName: 'other' });
    const keys = [
      poolKey(base, true),
      poolKey(base, false),
      poolKey(args, true),
      poolKey(renamed, true),
    ];
    expect(new Set(keys).size).toBe(4);
  });

  it('鍵與物件的欄位順序無關', () => {
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as typeof base;
    expect(poolKey(reordered, true)).toBe(poolKey(base, true));
  });

  it('elicitation 旗標不同的兩次取用各起一個子行程', async () => {
    const { pool: shared } = pool();
    const r = row();
    const config = serverConfig(r.options);
    const [human, none] = await Promise.all([
      shared.acquire(config, true),
      shared.acquire(config, false),
    ]);
    expect(human.shared).not.toBe(none.shared);
    expect(r.pids()).toHaveLength(2);
  }, 30_000);
});

describe('放棄重連之後', () => {
  it('放棄之後同時來兩次取用：只重開一份、只起 1 個子行程', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { initialDelayMs: 20, maxDelayMs: 40, maxAttempts: 2 } });
    const config = serverConfig(r.options);
    const { shared: old } = await shared.acquire(config, false);
    r.down();
    killAll(r.pids());
    await waitFor(() => logged.some((m) => m.includes('giving up after 2 consecutive')));

    r.up();
    const [x, y] = await Promise.all([
      shared.acquire(config, false),
      shared.acquire(config, false),
    ]);
    expect(x.shared).not.toBe(old);
    expect(y.shared).toBe(x.shared);
    expect(r.pids()).toHaveLength(1);
  }, 30_000);

  /**
   * 嘗試在 `tools/list` 之後才失敗（重連拿到超過上限的指引，#1824）：那一次的子行程當場收掉
   * （[#1835](https://github.com/DemianLi/nexus-agent/issues/1835)），放棄之後、關池之前一個都不剩。
   */
  it('嘗試在握手之後才失敗：放棄之後、關池之前沒有子行程', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { initialDelayMs: 20, maxDelayMs: 40, maxAttempts: 2 } });
    const file = join(mkdtempSync(join(tmpdir(), 'nexus-mcp-pool-instructions-')), 'instructions');
    cleanup.push(() => {
      rmSync(dirname(file), { recursive: true, force: true });
    });
    // 出處標頭 21 位元組 + 一個中文字 3 位元組 = 24，沒超過 40。
    writeFileSync(file, '短');
    const options: ServerConfigInput = {
      ...r.options,
      maxInstructionBytes: 40,
      connection: {
        ...(r.options.connection as { transport: 'stdio'; command: string; args: string[] }),
        env: { FIXTURE_INSTRUCTIONS_FILE: file },
      },
    };
    await shared.acquire(serverConfig(options), false);
    expect(r.pids()).toHaveLength(1);

    // 21 + 30 = 51 位元組，超過 40。
    writeFileSync(file, '字'.repeat(10));
    killAll(r.pids());
    await waitFor(() => logged.some((m) => m.includes('giving up after 2 consecutive')));
    const attempts = logged.filter((m) => m.includes('connection attempt failed'));
    expect(attempts).toHaveLength(2);
    for (const message of attempts) {
      expect(message).toContain('server instructions exceed maxInstructionBytes (40)');
    }
    expect(r.pids()).toEqual([]);
  }, 30_000);
});

describe('憑證引用的池鍵', () => {
  const config = serverConfig({
    serverName: 'srv',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', FIXTURE_SERVER],
      env: { MCP_TOKEN: { credential: 'GITHUB_PAT' }, PLAIN: 'plain' },
    },
  });
  const SECRET = 'tok-0123456789-secret';

  it('池鍵帶名字與指紋、不帶值；值一樣鍵就一樣，值換了鍵就換', () => {
    const key = poolKey(config, false, new Map([['GITHUB_PAT', SECRET]]));
    expect(key).toContain('GITHUB_PAT');
    expect(key).not.toContain(SECRET);
    expect(poolKey(config, false, new Map([['GITHUB_PAT', SECRET]]))).toBe(key);
    expect(poolKey(config, false, new Map([['GITHUB_PAT', `${SECRET}-2`]]))).not.toBe(key);
  });
});
