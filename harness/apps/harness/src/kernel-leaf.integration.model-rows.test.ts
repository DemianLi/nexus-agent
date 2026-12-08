/**
 * 組合模式下的模型供應端（#3833）：真的組合行程加真的對話行程（`kernel-paired.testkit.ts`），`live-model` 與 `cli-script`
 * 兩列由對話行程的 `LeafTree` 就地 `apply`、不送內核，`ModelPort` 在對話行程裡建。
 *
 * - 腳本與 `--live` 各跑完一輪。
 * - 取消與端點斷線：同一個情境在 single（測試行程裡的 `runServe`）與組合模式各跑一次，結果相同。
 * - 另插一列 id 不同的腳本列：組合模式下掉在 `apply`（`leaf-tree.ts`），選擇列指著它，對話行程起不來。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { BIN } from './kernel-composition-testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { LIVE_API_KEY_ENV } from './live-model.js';
import {
  fakeEndpoint,
  isMainCall,
  liveModelPatch,
  mainOnly,
} from './log-derived-history.fixture.js';
import type { FakeEndpoint } from './log-derived-history.fixture.js';
import { startScriptedServe } from './scripted-serve.js';
import type { ScriptedServe } from './scripted-serve.js';

const GUARD = { timeout: 180_000 };
const KEY = { [LIVE_API_KEY_ENV]: 'nvapi-fake-for-composition-model-rows' };
const THREAD = 'paired-thread';

interface Outcome {
  readonly status: string;
  readonly errorCode: string | undefined;
  readonly replies: readonly string[];
}

type Client = Paired['client'];

const opened: { close(): Promise<void> }[] = [];

beforeEach(() => {
  // single 在測試行程裡跑 `runServe`，金鑰從這個行程的環境讀；組合模式的對話行程另外經 `startPaired` 的 `env` 帶。
  vi.stubEnv(LIVE_API_KEY_ENV, KEY[LIVE_API_KEY_ENV]);
});

afterEach(async () => {
  for (const one of opened.splice(0).reverse()) await one.close().catch(() => undefined);
  vi.unstubAllEnvs();
});

async function endpoint(
  reply: string,
  hold: boolean,
): Promise<FakeEndpoint & { readonly held: Promise<void> }> {
  let markHeld = (): void => {};
  const held = new Promise<void>((resolve) => (markHeld = resolve));
  const upstream = await fakeEndpoint(
    mainOnly(() => ({ content: reply })),
    true,
    (body) => {
      if (!hold || !isMainCall(body)) return false;
      markHeld();
      return true;
    },
  );
  opened.push({ close: () => upstream.close({ closeAllConnections: true }) });
  return Object.assign(upstream, { held });
}

async function pairedLive(baseUrl: string): Promise<Client> {
  const paired = await startPaired({
    turns: [{ content: '沒有用到的腳本。' }],
    extraRows: liveModelPatch(baseUrl, ''),
    serveArgs: ['--live'],
    env: KEY,
  });
  opened.push(paired);
  return paired.client;
}

async function singleLive(baseUrl: string): Promise<Client> {
  const served: ScriptedServe = await startScriptedServe([{ content: '沒有用到的腳本。' }], {
    extraRows: liveModelPatch(baseUrl, ''),
    argv: ['--live'],
    env: KEY,
  });
  opened.push(served);
  return serveClient(served.running);
}

/** 跑一輪；`during` 在 `runStart` 之後、等收尾之前跑（取消、斷線用）。 */
async function turn(client: Client, during?: () => Promise<void>): Promise<Outcome> {
  const events = await client.openEvents(THREAD);
  expect((await client.runStart(THREAD, '你好')).type).toBe('success');
  await during?.();
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return {
    status: state.status,
    errorCode: state.errorCode,
    replies: state.entries.flatMap((entry) => (entry.kind === 'ai' ? [entry.text] : [])),
  };
}

const MODES = [
  ['single', singleLive],
  ['composition', pairedLive],
] as const;

describe.skipIf(BIN === undefined)('組合模式的模型供應端', GUARD, () => {
  it('腳本：覆寫 cli-script 的 config.turns，跑完一輪，回的是覆寫的腳本', async () => {
    const paired = await startPaired({ turns: [{ content: '組合模式換過的腳本。' }] });
    opened.push(paired);
    const outcome = await turn(paired.client);
    expect(outcome.errorCode).toBeUndefined();
    expect(outcome.replies).toEqual(['組合模式換過的腳本。']);
  });

  it('--live：live-model 那一列建的模型打到端點，跑完一輪', async () => {
    const upstream = await endpoint('組合模式的真模型回覆。', false);
    const outcome = await turn(await pairedLive(upstream.baseURL));
    expect(outcome.errorCode).toBeUndefined();
    expect(outcome.replies).toEqual(['組合模式的真模型回覆。']);
    expect(upstream.bodies.filter(isMainCall)).toHaveLength(1);
  });

  it('另插一列 id 不同的腳本列、選擇列指過去：組合模式下那一列掉了，對話行程起不來，訊息指名選擇列與那個 id', async () => {
    await expect(
      startPaired({
        turns: [{ content: '不該出現。' }],
        extraRows: `- insert:
    - id: other-script
      name: '@nexus/plugin-model-script'
      config: ${JSON.stringify({ turns: [{ content: '另插的腳本。' }] })}
- id: agent-default-model
  config:
    provider: other-script
`,
      }),
    ).rejects.toThrow(
      /agent-default-model 的 provider "other-script" 在清單上找不到（那一列被停用了）/,
    );
  });

  it('取消：模型請求進行中按停，single 與組合模式都是已停止、不帶碼，端點那條連線被斷開', async () => {
    const results: Outcome[] = [];
    for (const [, start] of MODES) {
      const upstream = await endpoint('不該講完。', true);
      const client = await start(upstream.baseURL);
      results.push(
        await turn(client, async () => {
          await upstream.held;
          expect((await client.runCancel(THREAD)).type).toBe('success');
        }),
      );
    }
    expect(results[0]).toMatchObject({ status: 'stopped', errorCode: undefined });
    expect(results[1]).toEqual(results[0]);
  });

  it('斷線：模型請求進行中端點斷開，single 與組合模式同一個結果', async () => {
    const results: Outcome[] = [];
    for (const [, start] of MODES) {
      const upstream = await endpoint('不該講完。', true);
      const client = await start(upstream.baseURL);
      results.push(
        await turn(client, async () => {
          await upstream.held;
          await upstream.close({ closeAllConnections: true });
        }),
      );
    }
    expect(results[0]?.status).toBe('failed');
    expect(results[1]).toEqual(results[0]);
  });
});
