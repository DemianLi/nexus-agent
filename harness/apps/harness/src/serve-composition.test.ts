import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { createCliPairLinks, MCP_COLLECT_MS } from './cli-composition.js';
import { PROCESS_SHUTDOWN_TIMEOUT_MS } from './process-shutdown.js';
import {
  compositionBinary,
  HOST_LADDER_TAIL_MS,
  SERVE_DRAIN_BUDGET_MS,
  SERVE_HOST_STOP_MS,
  SERVE_MCP_STOP_GRACE_MS,
  SERVE_PAIR_STOP_MS,
} from './serve-composition.js';
import { runServe } from './serve-run.js';
import { opsEndpointsConfigSchema } from './settings/ops-endpoints.js';

describe('compositionBinary', () => {
  const supervisorBinary = join('/opt', 'nexus', 'native', 'nexus-supervisor');

  it('環境變數有值就用它，不看設定列', () => {
    expect(
      compositionBinary(
        { mode: 'composition', supervisorBinary },
        { NEXUS_COMPOSITION_BIN: '/elsewhere/nexus-composition' },
      ),
    ).toBe('/elsewhere/nexus-composition');
  });

  it('環境變數沒設或是空字串：取設定列監督行程旁邊的 nexus-composition', () => {
    const sibling = join('/opt', 'nexus', 'native', 'nexus-composition');
    expect(compositionBinary({ mode: 'composition', supervisorBinary }, {})).toBe(sibling);
    expect(
      compositionBinary({ mode: 'composition', supervisorBinary }, { NEXUS_COMPOSITION_BIN: '' }),
    ).toBe(sibling);
  });

  it('兩者都沒有：回 undefined', () => {
    expect(compositionBinary({ mode: 'composition' }, {})).toBeUndefined();
  });
});

describe('runServe 的模式', () => {
  it('composition 跟 front 或 conversation 一起給就拋', async () => {
    const composition = { hostBridge: {} as never };
    await expect(runServe({ argv: [], composition, front: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
    await expect(runServe({ argv: [], composition, conversation: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
  });
});

describe('createCliPairLinks', () => {
  it('要日誌才建日誌那一條，MCP 那一條一律建', () => {
    const without = createCliPairLinks(false);
    expect(without.sessionLog).toBeUndefined();
    expect(without.mcp).toBeDefined();
    expect(createCliPairLinks(true).sessionLog).toBeDefined();
  });
});

describe('macOS 原生 serve 收尾的預算（#3958）', () => {
  it('/readyz 時間窗的上限就是預算裡的那一段：設定列多 1 毫秒就被拒', () => {
    const drain = (drainMs: number) =>
      opsEndpointsConfigSchema.safeParse({ probes: { drainMs } }).success;
    expect(drain(SERVE_DRAIN_BUDGET_MS)).toBe(true);
    expect(drain(SERVE_DRAIN_BUDGET_MS + 1)).toBe(false);
  });

  it('serve 收自己、等一對（兩支同時）、強制收那一步，最壞加起來短於 serve 的收尾上限', () => {
    const worst =
      SERVE_DRAIN_BUDGET_MS + Math.max(SERVE_PAIR_STOP_MS, SERVE_HOST_STOP_MS) + MCP_COLLECT_MS;
    expect(worst).toBeLessThan(PROCESS_SHUTDOWN_TIMEOUT_MS);
  });

  it('宿主收 MCP server 的梯度跑得完才輪到強制收', () => {
    expect(2 * SERVE_MCP_STOP_GRACE_MS + HOST_LADDER_TAIL_MS).toBeLessThan(SERVE_HOST_STOP_MS);
  });

  it('梯度最後一段的數字跟宿主的原始碼一致（KILL_WAIT 0.5 秒、兩個 20 毫秒的 POLL）', () => {
    const stdio = readFileSync(
      fileURLToPath(
        new URL('../../../native/sandbox-spawner/host/src/mcp/stdio.rs', import.meta.url),
      ),
      'utf8',
    );
    const millis = (name: string): number =>
      Number(
        new RegExp(`const ${name}: Duration = Duration::from_millis\\((\\d+)\\);`, 'u').exec(
          stdio,
        )?.[1],
      );
    expect(millis('KILL_WAIT') + 2 * millis('POLL')).toBe(HOST_LADDER_TAIL_MS);
  });
});
