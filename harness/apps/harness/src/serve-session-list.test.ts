/**
 * 產品路徑上的 `GET /threads`。
 *
 * 讀得對不對在 [`session-list.test.ts`](./session-list.test.ts)；這一檔問的是只有產品路徑上量得到的：
 *
 * 1. **列表一條 agent 都不建。** 量具是一顆只記次數的見證 plugin（`assembly-witness.fixture.ts`）：每組一份 agent
 *    就 `apply` 一次。serve 啟動時會先試組一份再收掉，所以起來之後是 1；列完之後還是 1，切過去一條才變 2
 *    ——那一步同時證明量具會動。
 * 2. **不拿寫租約。** 別的把手握著那一份時，續接會拋；列表照樣列得出來。
 * 3. **列出來的切得過去**，而且接回來的是那一份日誌，不是新開。
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THREADS_PATH, createWireClient } from '@nexus/wire';
import type { ThreadListOutcome } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loginToServe,
  fetchWithCookie,
  loopbackRequest,
  noSessions,
  serveClient,
  TEST_BROWSER_AUTH,
  useCleanup,
} from './fixtures.js';
import { assemblyWitness, resetAssemblyWitness } from './assembly-witness.fixture.js';
import { openJsonlSessionStore, projectKey } from './jsonl-session-store.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import {
  LEGACY_TWO_FILE_FORMAT_VERSION,
  sessionEventsOf,
  writeGenerationFile,
} from './session-files.fixture.js';
import { createWireHandler } from './wire-handler.js';
import { fakePumpAgent } from './fake-agent.fixture.js';
import { driveTurn, SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});
const { defer } = useCleanup();

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'nexus-serve-list-'));
}

const WITNESS = fileURLToPath(new URL('./assembly-witness.patch.yml', import.meta.url));

/** `root` 省略即不給 `--session-log`。每一台都掛見證 plugin，起之前歸零。 */
async function start(root: string | undefined): Promise<RunningServe> {
  resetAssemblyWitness();
  running = await runServe({
    argv: [
      '--port',
      '0',
      '--patch',
      WITNESS,
      ...(root === undefined ? [] : ['--session-log', root]),
    ],
    log: () => undefined,
    env: {},
  });
  return running as RunningServe;
}

async function stop(server: RunningServe): Promise<void> {
  await server.close();
  running = undefined;
}

async function list(server: RunningServe): Promise<ThreadListOutcome> {
  return (await serveClient(server)).listThreads();
}

/** 這台 server 起來之後替 thread 組過幾份 agent：扣掉啟動時試組的那一份。見檔頭第 1 件。 */
function agentsBuilt(): number {
  return assemblyWitness.applied - 1;
}

describe('GET /threads', () => {
  it(
    '重開之後列得出以前的 thread：由新到舊、標題是第一句話，列表一條 agent 都不建',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await tmp();
      const first = await start(root);
      await driveTurn(first, 'alpha', '先開的那條');
      await driveTurn(first, 'beta', '後開的那條');
      await stop(first);

      const second = await start(root);
      // 啟動時試組的那一份組了也收了。
      expect(assemblyWitness).toEqual({ applied: 1, disposed: 1 });
      const listed = await list(second);
      expect(listed).toEqual({
        kind: 'ok',
        result: {
          // 釘選與封存兩個集合跟著列表走；沒人釘過就是空的。
          pinnedThreadIds: [],
          archivedThreadIds: [],
          unreadable: 0,
          items: [
            expect.objectContaining({
              threadId: 'beta',
              title: '後開的那條',
              running: false,
              blank: false,
            }),
            expect.objectContaining({
              threadId: 'alpha',
              title: '先開的那條',
              running: false,
              blank: false,
            }),
          ],
        },
      });
      expect(agentsBuilt()).toBe(0);

      // 量具會動：切過去一次，agent 就建了。
      await driveTurn(second, 'alpha', '接著講');
      expect(agentsBuilt()).toBe(1);
      // 標題還是第一句；剛講過話的那條排到最前面。
      const again = await list(second);
      expect(
        again.kind === 'ok' && again.result.items.map((item) => [item.threadId, item.title]),
      ).toEqual([
        ['alpha', '先開的那條'],
        ['beta', '後開的那條'],
      ]);
      await stop(second);

      // 切過去接的是那一份：同一個檔接著寫，中間一顆 end-seed。
      const events = await sessionEventsOf(join(root, projectKey(process.cwd())), 'alpha');
      expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(2);
      expect(events.filter((event) => event.type === 'session/end-seed')).toHaveLength(1);
    },
  );

  it(
    '重開之後讀得到背景子代理落盤的那份對話（#871）：不建 agent；別條 thread 的、header 對不上的讀不到',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await tmp();
      const first = await start(root);
      await driveTurn(first, 'alpha', '主對話');
      await stop(first);

      // 子代理的日誌是 `<thread>/<runId>`，header 指回 root；手寫一份舊版本世代檔（真的由背景子代理產出的在 subagent-history-wire.test.ts 量過）。
      const directory = join(root, projectKey(process.cwd()));
      const runId = 'bg-0123456789ab';
      const turn = (type: string, seq: number, data: unknown) =>
        `${JSON.stringify({ type, seq, time: seq + 1, data })}\n`;
      await writeGenerationFile(
        directory,
        `alpha/${runId}`,
        LEGACY_TWO_FILE_FORMAT_VERSION,
        turn('turn/start', 0, { kind: 'message', text: '派給子代理的話' }) +
          turn('turn/end', 1, {}),
        { parentSession: 'alpha' },
      );
      // header 指向別條 thread：即使檔名在 alpha 底下也不讀。
      await writeGenerationFile(
        directory,
        'alpha/bg-aaaaaaaaaaaa',
        LEGACY_TWO_FILE_FORMAT_VERSION,
        turn('turn/end', 0, {}),
        { parentSession: 'beta' },
      );

      const second = await start(root);
      const client = await serveClient(second);
      const found = await client.subagentHistory('alpha', runId);
      expect(found.kind === 'ok' && found.result.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(found)).toContain('派給子代理的話');
      expect(await client.subagentHistory('alpha', 'bg-aaaaaaaaaaaa')).toMatchObject({
        kind: 'rejected',
      });
      expect(await client.subagentHistory('beta', runId)).toMatchObject({ kind: 'rejected' });
      expect(agentsBuilt()).toBe(0);
    },
  );

  it(
    '別的把手握著那一份：照樣列得出來，也沒有建 agent',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await tmp();
      const first = await start(root);
      await driveTurn(first, 'alpha', '握著的那條');
      await stop(first);
      const holder = await openJsonlSessionStore({
        directory: join(root, projectKey(process.cwd())),
      }).resume('alpha');

      defer(() => holder.stored.close());
      const second = await start(root);
      const listed = await list(second);
      expect(listed.kind === 'ok' && listed.result.items.map((item) => item.threadId)).toEqual([
        'alpha',
      ]);
      expect(agentsBuilt()).toBe(0);
      // 對照組：真的去接，撞上握著的把手。
      await expect(driveTurn(second, 'alpha', '接不回來')).rejects.toThrow();
      await stop(second);
    },
  );

  /**
   * 零設定的 serve 預設落盤：重開也列得出上一次的 thread。
   */
  it(
    '沒給 --session-log：預設落在 harness home，重開之後照樣列得出來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const first = await start(undefined);
      await driveTurn(first, 'alpha', '零設定那條');
      await stop(first);

      const second = await start(undefined);
      const listed = await list(second);
      expect(listed.kind === 'ok' && listed.result.items.map((item) => item.threadId)).toEqual([
        'alpha',
      ]);
    },
  );

  it('組裝時沒接落盤（手搭的 handler）：講「列不出來」，不是一份空清單', async () => {
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      createAgent: async () => {
        throw new Error('列表不該建 agent');
      },
    });
    const wireFetch: typeof globalThis.fetch = async (input, init) =>
      handler.handle(loopbackRequest(input as string, init));
    const client = createWireClient({ baseUrl: 'http://wire.test', fetch: wireFetch });
    defer(() => handler.close());
    const listed = await client.listThreads();
    expect(listed.kind).toBe('rejected');
    expect(listed.kind === 'rejected' && listed.message).toContain('沒接落盤');
  });

  it('還沒有任何 thread：一份空清單', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const server = await start(await tmp());
    expect(await list(server)).toEqual({
      kind: 'ok',
      result: { pinnedThreadIds: [], archivedThreadIds: [], items: [], unreadable: 0 },
    });
  });

  /**
   * **`GET` 也要帶 JSON 的 content-type**：不帶就是一個不發 preflight 的跨來源 simple request，而這份回應是
   * 每一條 thread 的標題，標題是從第一句話來的（`THREADS_PATH` 的說明）。
   */
  it(
    '載體層：沒帶或帶 simple request 認得的 content-type 是 415，別的 method 是 404',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const server = await start(await tmp());
      // 沒有會話 cookie 的話連 415 都輪不到：401 排在媒體型別閘門之前。
      expect((await fetch(`${server.url}${THREADS_PATH}`)).status).toBe(401);
      const authed = fetchWithCookie(await loginToServe(server));
      expect((await authed(`${server.url}${THREADS_PATH}`)).status).toBe(415);
      // `text/plain` 是 CORS 放行、不發 preflight 的三個值之一：擋得住它，閘門才不是裝飾。
      expect(
        (
          await authed(`${server.url}${THREADS_PATH}`, {
            headers: { 'content-type': 'text/plain' },
          })
        ).status,
      ).toBe(415);
      expect(
        (
          await authed(`${server.url}${THREADS_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await authed(`${server.url}${THREADS_PATH}`, {
            headers: { 'content-type': 'application/json' },
          })
        ).status,
      ).toBe(200);
    },
  );
});

/**
 * `running` 那一格。**產品路徑上量不到**：假模型一輪當場跑完，列表打過去的時候早就停了。所以換一顆停在半路的
 * agent，走同一個 handler——標記來自 handler 手上活著的 thread，跟 serve 怎麼組裝無關。
 */
describe('running 標記', () => {
  it('正在跑的那條標 running，沒開過的不標，也不為了標記去建它', async () => {
    let created = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = fakePumpAgent({
      // 一顆事件都不吐，放行之前停在第一個 `next()`。
      streamEvents: async () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await held;
            return { done: true as const, value: undefined };
          },
        }),
      }),
      getState: async () => ({ values: {} }),
    });
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      createAgent: async () => {
        created += 1;
        return {
          agent,
          attachSessions: noSessions,
          commands: { find: () => undefined, list: () => [] },
          dispose: async () => undefined,
        };
      },
      listThreads: async () => ({
        unreadable: 0,
        access: new Map([
          ['busy', { profile: 'full' as const }],
          ['cold', { profile: 'full' as const }],
        ]),
        items: [
          { threadId: 'busy', updatedAt: 2, blank: false, title: '跑著的' },
          { threadId: 'cold', updatedAt: 1, blank: false, title: '沒開過的' },
        ],
      }),
    });
    const wireFetch: typeof globalThis.fetch = async (input, init) =>
      handler.handle(loopbackRequest(input as string, init));
    const client = createWireClient({ baseUrl: 'http://wire.test', fetch: wireFetch });

    defer(() => handler.close());
    defer(() => void release());
    await client.runStart('busy', '開始跑');
    await vi.waitFor(async () => {
      const listed = await client.listThreads();
      expect(
        listed.kind === 'ok' && listed.result.items.map((item) => [item.threadId, item.running]),
      ).toEqual([
        ['busy', true],
        ['cold', false],
      ]);
    });
    expect(created).toBe(1);

    release();
    await vi.waitFor(async () => {
      const listed = await client.listThreads();
      expect(listed.kind === 'ok' && listed.result.items[0]?.running).toBe(false);
    });
    expect(created).toBe(1);
  });
});
