import { GOAL_COMMAND_NAME, GOAL_NONE_MESSAGE } from '@nexus/plugin-goal';
import { PLAN_COMMAND_NAME, PLAN_ENTERED_MESSAGE } from '@nexus/plugin-plan-mode';

import {
  appendDecision,
  emptyConversation,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { documentedFixture } from './documented-fixture.js';
import {
  approvalAt,
  loginToServe,
  foldTurn,
  OPTIONAL_ROWS_PATCH,
  serveClient,
} from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';

const OPTIONAL_ARGV = ['--patch', OPTIONAL_ROWS_PATCH] as const;
import { DEFAULT_PORT, parseServeArgs, runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

/**
 * 進入點。
 *
 * 起在 port 0——由作業系統挑一個空的，所以這條測試可以跟別人平行跑，也不需要任何
 * 憑證或外部服務。
 * 它驗的是**整條線真的接得起來**：CLI 的組裝 → pump → SSE → 瀏覽器端 client →
 * 折疊器，中間走真的 HTTP。
 */

let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

describe('serve 的旗標', () => {
  it('預設值就是文件上寫的那些', () => {
    expect(parseServeArgs([])).toEqual({
      live: false,
      port: DEFAULT_PORT,
      // 只認 loopback；放在反向代理後面才要指名。
      trustedHosts: [],
      // **續行 serve 預設開、CLI 預設關**：serve 要核准時停下來等人，不會空轉；
      // CLI 的 `HEADLESS_APPROVALS` 確定性拒絕，續行只會一再撞同一個拒絕。
      goalDriver: true,
      // 印設定預設關——它是一個診斷出口，不是一種跑法。
      dumpConfig: false,
      dumpConfigSchema: false,
      dumpDefaultConfig: false,
      help: false,
      version: false,
    });
  });

  it('續行預設開；--no-goal-driver 關得掉；--goal-driver 是明講要開', () => {
    expect(parseServeArgs([]).goalDriver).toBe(true);
    expect(parseServeArgs(['--no-goal-driver']).goalDriver).toBe(false);
    expect(parseServeArgs(['--goal-driver']).goalDriver).toBe(true);
  });

  it('--goal-driver 與 --no-goal-driver 一起給就當場說清楚', () => {
    expect(() => parseServeArgs(['--goal-driver', '--no-goal-driver'])).toThrow(
      '--goal-driver 與 --no-goal-driver 不能一起給',
    );
  });

  it('用法文字說得出怎麼關', () => {
    expect(() => parseServeArgs(['--port', '七'])).toThrow('--no-goal-driver');
  });

  it('--unix-socket（#2369）：要配 --socket-group 與 --public-url，不能配 --port', () => {
    const url = ['--public-url', 'https://app.example/nexus'];
    expect(
      parseServeArgs(['--unix-socket', '/run/nexus/s', '--socket-group', '101', ...url]).unixSocket,
    ).toEqual({ path: '/run/nexus/s', group: 101 });
    expect('unixSocket' in parseServeArgs([])).toBe(false);
    expect(() => parseServeArgs(['--unix-socket', '/run/nexus/s', ...url])).toThrow(
      '--unix-socket 要配 --socket-group',
    );
    expect(() => parseServeArgs(['--socket-group', '101', ...url])).toThrow(
      '--socket-group 要配 --unix-socket',
    );
    expect(() => parseServeArgs(['--unix-socket', '', ...url])).toThrow(
      '--unix-socket 要給 socket 的路徑',
    );
    expect(() =>
      parseServeArgs(['--unix-socket', '/run/nexus/s', '--socket-group', '101']),
    ).toThrow('--unix-socket 要配 --public-url');
    // 明著給的 port 才算撞：預設的 port 不擋。
    expect(() =>
      parseServeArgs([
        '--unix-socket',
        '/run/nexus/s',
        '--socket-group',
        '101',
        '--port',
        String(DEFAULT_PORT),
        ...url,
      ]),
    ).toThrow('--unix-socket 不能配 --port');
    expect(() =>
      parseServeArgs(['--unix-socket', '/run/nexus/s', '--socket-group', 'nginx', ...url]),
    ).toThrow('--socket-group 要給代理所在群組的數字 gid');
  });

  it('port 不是合法整數就當場說清楚', () => {
    expect(() => parseServeArgs(['--port', '七'])).toThrow('--port 要給 0 到 65535');
    expect(() => parseServeArgs(['--port', '99999'])).toThrow('--port 要給 0 到 65535');
  });

  it('壓縮旗標（#1570）：預設不壓；gzip 帶預設等級與門檻；不合法當場說清楚', () => {
    expect('compression' in parseServeArgs([])).toBe(false);
    expect(parseServeArgs(['--compression', 'none']).compression).toBeUndefined();
    expect(parseServeArgs(['--compression', 'gzip']).compression).toEqual({
      level: 1,
      thresholdBytes: 1024,
    });
    expect(
      parseServeArgs([
        '--compression',
        'gzip',
        '--compression-level',
        '9',
        '--compression-threshold',
        '0',
      ]).compression,
    ).toEqual({ level: 9, thresholdBytes: 0 });

    expect(() => parseServeArgs(['--compression', 'gzip', '--compression-level', '10'])).toThrow(
      /0 到 9/u,
    );
    expect(() => parseServeArgs(['--compression', 'gzip', '--compression-level', '1.5'])).toThrow(
      /0 到 9/u,
    );
    expect(() => parseServeArgs(['--compression', 'gzip', '--compression-threshold=-1'])).toThrow(
      /非負整數/u,
    );
    expect(() => parseServeArgs(['--compression', 'brotli'])).toThrow(/none 或 gzip/u);
    // 逐欄獨立驗：沒打開 gzip 時給等級或門檻照收、不用；值本身不合法照樣擋。
    expect(parseServeArgs(['--compression-level', '3']).compression).toBeUndefined();
    expect(
      parseServeArgs(['--compression', 'none', '--compression-threshold', '10']).compression,
    ).toBeUndefined();
    expect(() => parseServeArgs(['--compression-level', '10'])).toThrow(/0 到 9/u);
    expect(() => parseServeArgs(['--compression', 'none', '--compression-threshold', 'x'])).toThrow(
      /非負整數/u,
    );
  });

  it('--patch 給空字串是錯的，不是「沒給」', () => {
    expect(() => parseServeArgs(['--patch', '  '])).toThrow('--patch 要給一個檔案路徑');
  });

  it('--help 只印用法，不起 server', async () => {
    const lines: string[] = [];
    const result = await runServe({ argv: ['--help'], log: (line) => lines.push(line) });
    expect(result).toBeUndefined();
    expect(lines.join('\n')).toContain('pnpm --filter @nexus/harness run serve');
  });
});

describe('起起來之後', () => {
  it(
    'port 被佔住時說得出原因，而不是行程莫名其妙地死掉',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      running = await runServe({
        argv: ['--port', '0', ...OPTIONAL_ARGV],
        log: () => undefined,
        env: {},
      });
      const taken = Number(new URL((running as RunningServe).url).port);
      // 第二台要有自己的 home：同一個 home 在綁 port 之前就被 home 鎖擋下，這一條量的是 port 那一關。
      const otherHome = await mkdtemp(join(tmpdir(), 'nexus-serve-port-'));
      try {
        await expect(
          runServe({
            argv: ['--port', String(taken)],
            log: () => undefined,
            env: { [HARNESS_HOME_ENV]: otherHome },
          }),
        ).rejects.toThrow(/EADDRINUSE|address already in use/);
      } finally {
        await rm(otherHome, { recursive: true, force: true });
      }
    },
  );

  it('瀏覽器端連得上，而且一路折得出對話', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const lines: string[] = [];
    running = await runServe({
      argv: ['--port', '0', ...OPTIONAL_ARGV],
      log: (line) => lines.push(line),
      env: {},
    });
    expect(running).toBeDefined();
    const started = running as RunningServe;
    const printed = lines.filter((line) => !line.includes('未稽核的覆蓋層'));
    expect(printed[0]).toContain(started.url);
    expect(printed.some((line) => line.includes('假模型'))).toBe(true);
    expect(printed.some((line) => line.includes('echo'))).toBe(true);

    const client = await serveClient(started);
    const events = await client.openEvents('web');
    await client.runStart('web', '把這句話回聲一次。');

    const state = await foldTurn(events);

    // 預設清單只有 echo，而 CLI 的假模型腳本第一輪就是呼叫它——「工具真的接上了」
    // 因此是這條線上看得到的事，不是靠讀 log 推的。
    const tools = state.entries.filter((entry) => entry.kind === 'tool');
    expect(tools.map((entry) => (entry.kind === 'tool' ? entry.name : ''))).toContain('echo');
    expect(state.entries.some((entry) => entry.kind === 'ai' && entry.text.length > 0)).toBe(true);
    expect(state.status).toBe('idle');
  });
});

describe('gzip 壓縮接上了 serve（#1570）', () => {
  /** 帶著登入 cookie 打 `GET /threads`，回 `content-encoding`。 */
  async function listEncoding(argv: readonly string[]): Promise<string | null> {
    running = await runServe({
      argv: ['--port', '0', ...OPTIONAL_ARGV, ...argv],
      log: () => undefined,
      env: {},
    });
    const started = running as RunningServe;
    const cookie = await loginToServe(started);
    const response = await fetch(`${started.url}/threads`, {
      headers: { cookie, 'accept-encoding': 'gzip', 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    return response.headers.get('content-encoding');
  }

  it('--compression gzip：JSON 回應壓縮再送', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    expect(await listEncoding(['--compression', 'gzip', '--compression-threshold', '0'])).toBe(
      'gzip',
    );
  });

  it('不給旗標：不壓', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    expect(await listEncoding([])).toBeNull();
  });
});

/**
 * **工具本體拋錯不會把 serve 行程弄掛**。
 *
 * 在 vitest 裡行程不會真的死（vitest 自己接住了），所以判準是**這條測試期間的未處理 rejection 數**，再加上
 * 「同一條 thread 再送一句、另一條 thread 也送一句都跑得完」那一半。
 */
describe('serve 上的工具拋錯', () => {
  it(
    '同一條 thread 再送一句、另一條 thread 也送一句都跑得完，沒有未處理的 rejection',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const unhandled: unknown[] = [];
      const record = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', record);
      try {
        running = await runServe({
          argv: ['--port', '0', ...OPTIONAL_ARGV, '--patch', 'src/tool-throw.patch.yml'],
          log: () => undefined,
          env: {},
        });
        const client = await serveClient(running as RunningServe);

        const converse = async (threadId: string, sentences: readonly string[]) => {
          const events = await client.openEvents(threadId);
          let state: ConversationState = emptyConversation();
          for (const sentence of sentences) {
            await client.runStart(threadId, sentence);
            state = await foldTurn(events, state);
            expect(state.status).toBe('idle');
          }
          return state;
        };

        // 腳本第一句就叫那顆一律拋錯的 `echo`；第二句落在腳本的第四輪。
        await converse('first', ['把這句話回聲一次。', '再說一句。']);
        // 另一條 thread 有自己的一份假模型，又撞一次拋錯。
        await converse('second', ['把這句話回聲一次。']);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(unhandled.map(String)).toEqual([]);
      } finally {
        process.off('unhandledRejection', record);
      }
    },
  );
});

/**
 * **這一條守的是 `serve-run.ts` 那一行組裝**，不是發派面本身——那一整套在
 * [`slash-wire.test.ts`](./slash-wire.test.ts) 裡對著自己建的 handler 走完。
 * 這裡只問一件事：`createCliAgent` 回的那個註冊點有沒有真的一路傳到線上。
 *
 * 紅了而 `slash-wire.test.ts` 還綠著，代表發派面是好的、`serve-run.ts` 沒接上。
 */
describe('serve 的命令面', () => {
  it('預設清單起的 server 上，瀏覽器打得到 /plan', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    running = await runServe({
      argv: ['--port', '0', ...OPTIONAL_ARGV],
      log: () => undefined,
      env: {},
    });
    const started = running as RunningServe;
    const client = await serveClient(started);
    await client.openEvents('planning');

    const listed = await client.slashList('planning');
    if (listed.kind !== 'ok') throw new Error(listed.message);
    expect(listed.commands.map((command) => command.name)).toContain(PLAN_COMMAND_NAME);

    // 不用任何旗標，瀏覽器自己打得開計劃模式。
    expect(await client.slashRun('planning', `/${PLAN_COMMAND_NAME}`)).toEqual({
      kind: 'success',
      command_id: expect.any(String),
      text: PLAN_ENTERED_MESSAGE,
    });
  });

  it(
    '**每條 thread 各有各的目標**——`/goal` 在真的 serve 上找得到自己那一份',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      // 這一條同時是 `/goal` 那個「一份 registry 只接一份日誌」假設的實地驗收：
      // `serve-run.ts` 每個 thread 呼叫一次 `createCliAgent`，所以各自一份 registry 一份日誌。
      // 假設破掉的話這裡不會靜靜串台，會直接收到 `goalAmbiguousMessage` 那句錯誤。
      //
      // **續行關掉**：開著的話 `/goal 把測試修綠` 之後 alpha 自己會開一輪，第三次問 alpha 撞上就回「正在跑」。
      // 開著的話這條是賭第二、三次請求搶在那一輪的耐久檢查點（`flush()`）寫完之前，第三次之前多等 80ms 就紅。
      // 這一條驗的是目標各自一份，續行有下面兩條專門的測試。
      running = await runServe({
        argv: ['--port', '0', ...OPTIONAL_ARGV, '--no-goal-driver'],
        log: () => undefined,
        env: {},
      });
      const started = running as RunningServe;
      const client = await serveClient(started);
      await client.openEvents('alpha');
      await client.openEvents('beta');

      const created = await client.slashRun('alpha', `/${GOAL_COMMAND_NAME} 把測試修綠`);
      if (created.kind !== 'success') throw new Error(JSON.stringify(created));
      expect(created.text).toContain('目標建好了');
      expect(created.text).toContain('目標：把測試修綠');

      // beta 看不到 alpha 的目標。
      const other = await client.slashRun('beta', `/${GOAL_COMMAND_NAME}`);
      if (other.kind !== 'success') throw new Error(JSON.stringify(other));
      expect(other.text).toBe(GOAL_NONE_MESSAGE);

      // 而 alpha 自己再問一次還在。
      const again = await client.slashRun('alpha', `/${GOAL_COMMAND_NAME}`);
      if (again.kind !== 'success') throw new Error(JSON.stringify(again));
      expect(again.text).toContain('目標：把測試修綠');
    },
  );

  it(
    '**沒先訂事件流就打 `/goal` 也接得上**——服務是 lazy 的，不依賴任何接線步驟',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      // 服務在第一次被問到時才建，建的時候就讀 `log.events` 重播，所以「先發派」與「先 `openEvents`」是同一條路。
      running = await runServe({
        argv: ['--port', '0', ...OPTIONAL_ARGV],
        log: () => undefined,
        env: {},
      });
      const started = running as RunningServe;
      const client = await serveClient(started);

      const created = await client.slashRun('gamma', `/${GOAL_COMMAND_NAME} 把測試修綠`);
      if (created.kind !== 'success') throw new Error(JSON.stringify(created));
      expect(created.text).toContain('目標建好了');
    },
  );
});

/**
 * **`/goal` 建立或 resume 之後立刻排第一輪續行**：
 * 整條線——真的 `runServe`、真的斜線命令、真的 pump。斜線命令走 `wire-handler` 的執行器、不經過 pump，所以這一條
 * 只有在 pump 自己看著 root 日誌上的 `goal/change` 時才過得了；人從頭到尾沒有說過一句話。
 */
describe('/goal 之後的續行', () => {
  /** 等第一輪續行收尾。它沒開始的話下行永遠沒有 root 的 `completed`，所以給一個期限。 */
  async function untilFirstRound(
    events: Parameters<typeof foldTurn>[0],
  ): Promise<ConversationState> {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('打 /goal 之後 5 秒內一輪續行都沒有開始')), 5000),
    );
    return Promise.race([foldTurn(events), timeout]);
  }

  it('沒給旗標（預設開）：打 /goal 之後不說話，第 1 輪自己開始', async () => {
    running = await runServe({
      argv: ['--port', '0', ...OPTIONAL_ARGV],
      log: () => undefined,
      env: {},
    });
    const client = await serveClient(running as RunningServe);
    const events = await client.openEvents('goal-cmd');
    const created = await client.slashRun('goal-cmd', `/${GOAL_COMMAND_NAME} 把測試修綠`);
    if (created.kind !== 'success') throw new Error(JSON.stringify(created));

    const state = await untilFirstRound(events);
    // 假模型回聲：有它的回覆，代表模型真的被叫了一輪。
    expect(JSON.stringify(state.entries)).toContain('回聲：');
  }, 15000);

  it('--no-goal-driver：打 /goal 之後一輪都不排', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    running = await runServe({
      argv: ['--port', '0', ...OPTIONAL_ARGV, '--no-goal-driver'],
      log: () => undefined,
      env: {},
    });
    const client = await serveClient(running as RunningServe);
    const events = await client.openEvents('goal-cmd-off');
    const created = await client.slashRun('goal-cmd-off', `/${GOAL_COMMAND_NAME} 把測試修綠`);
    if (created.kind !== 'success') throw new Error(JSON.stringify(created));
    // 給排程器一個機會：同一個 tick 之後再等一下，下行上不該出現任何 root 的收尾。
    const outcome = await Promise.race([
      foldTurn(events).then(() => 'ran' as const),
      new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 300)),
    ]);
    expect(outcome).toBe('quiet');
  });
});

/**
 * **這一條同時是一組對照。**
 * CLI 與 eval 那兩個入口把核准關掉了（收不了決定，停下來只會作廢一整輪），而
 * `serve` 這條刻意維持開著——瀏覽器那端真的按得下去。兩邊的差別是選的不是漏的，
 * 而這條是「serve 沒有跟著關掉」的證據：它整條走過提問 → 停住 → 按核准 → 收結果。
 * 它紅了而 `cli.test.ts` 的「CLI 的核准政策」還綠著，代表關錯了入口。
 */
describe('核准那份清單', () => {
  it(
    'docs/operations/permissions.md 寫的那道指令真的停得下來，也接得回去',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      running = await runServe({
        // **fixture 是從 `docs/operations/permissions.md` 讀進來的，不是抄的**——文件教人跑的那道
        // 指令改了路徑，這一條會當場紅。預設清單不觸發
        // 任何中斷，少了它「核准工具」那半句在瀏覽器裡跑不出來。
        argv: ['--port', '0', ...OPTIONAL_ARGV, '--patch', documentedFixture()],
        log: () => undefined,
        env: {},
      });
      const started = running as RunningServe;
      const client = await serveClient(started);
      const events = await client.openEvents('gated');
      await client.runStart('gated', '把這句話回聲一次。');

      let state: ConversationState = emptyConversation();
      const drainUntil = async (done: (current: ConversationState) => boolean) => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) {
            break;
          }
          state = reduceConversation(state, next.value);
        }
      };

      await drainUntil((current) => current.status === 'awaiting-input');
      const pending = approvalAt(state.pendings);
      expect(pending.actions.map((action) => action.name)).toEqual(['echo']);
      expect(pending.allowedDecisions).toEqual(['approve', 'reject']);
      // 停住的時候工具還沒跑——不然這條驗的只是「畫面上有張卡片」。卡本身是有的：`tool/call`
      // 在核准之前就記，pump 照它開卡；還沒跑的樣子是執行中、沒有結果文字。
      expect(
        state.entries
          .filter((entry) => entry.kind === 'tool')
          .map((entry) => (entry.kind === 'tool' ? [entry.name, entry.status, entry.text] : [])),
      ).toEqual([['echo', 'running', undefined]]);

      state = appendDecision(state, pending.interruptId, 'approve');
      await client.inputRespond('gated', {
        namespace: [...pending.namespace],
        interrupt_id: pending.interruptId,
        response: uniformDecisions(pending, 'approve'),
      });

      // 核准之後 echo 真的跑了。**不能只等 idle**：中斷那一輪自己也發 completed。
      await drainUntil((current) =>
        current.entries.some((entry) => entry.kind === 'tool' && entry.status === 'done'),
      );
      expect(
        state.entries
          .filter((entry) => entry.kind === 'tool')
          .map((entry) => (entry.kind === 'tool' ? [entry.name, entry.status] : [])),
      ).toEqual([['echo', 'done']]);
    },
  );

  it(
    'serve 的每條對話都掛了插話：停在核准點時送的插話進 next-step（#710）',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      running = await runServe({
        argv: ['--port', '0', ...OPTIONAL_ARGV, '--patch', documentedFixture()],
        log: () => undefined,
        env: {},
      });
      const client = await serveClient(running as RunningServe);
      const events = await client.openEvents('steer');
      await client.runStart('steer', '把這句話回聲一次。');
      let state = await foldTurn(events);
      expect(state.status).toBe('awaiting-input');

      expect((await client.runStart('steer', '回聲完順便說聲好', { mode: 'steer' })).type).toBe(
        'success',
      );
      // 沒掛的話它退成排隊，落在 `inbox`：兩個都等，才分得出是哪一條。
      while (state.inboxNextStep.length === 0 && state.inbox.length === 0) {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了');
        state = reduceConversation(state, next.value);
      }
      expect(state.inboxNextStep.map((item) => item.text)).toEqual(['回聲完順便說聲好']);
      expect(state.inbox).toEqual([]);
    },
  );
});
