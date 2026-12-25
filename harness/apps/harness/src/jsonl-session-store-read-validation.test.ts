/**
 * 讀盤時的驗證：
 *
 * - 信封：逐行驗，與 core 的 seed 共用 `assertSessionEventEnvelope`；壞行照 recoverable：
 *   後面有收尾就整份拒，在尾巴就當撕裂的尾巴丟掉。離線掃描照 header 的版本分流：這一版的照驗，比這一版新的不驗。
 * - header：各格的形狀與鍵白名單，與 `create` 共用 `assertStoredHeaderFields`；排在版本判定之後；`acceptNewer`
 *   讀比這一版新的整支不跑。
 * - 讀回來的每一筆跑 core 的單筆資料規則。
 * - 同一個子代理的 `subagent/catalog` 只能登記一次、`childId` 要是字串、`mode` 與 `callId` 要是認得的值。
 * - 事件之間的關係錯掉就拒開（core 的 `createSessionRelationshipChecker`），
 *   標題的來源由 harness 驗；為舊形狀留的分支照常讀回。
 *
 * 出貨夾具照常讀回由 `session-format-fixtures.test.ts` 管（新規則跑在同一條讀取路徑上）。
 */

import { describe, expect, it } from 'vitest';

import {
  TOOL_NOT_STARTED,
  SESSION_LOG_FORMAT_VERSION,
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLog,
} from '@nexus/core';

import { readSessionLogs } from './eval/session-scan.js';
import {
  openJsonlSessionStore,
  parseHeader,
  parseJsonlSessionBody,
} from './jsonl-session-store.js';
import { LEGACY_TWO_FILE_FORMAT_VERSION, writeGenerationFile } from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

/** 一行一筆的日誌本文：物件補上 `seq`（它的位置）與 `time: 1` 再序列化；字串原樣寫成一行（`JSON.stringify` 寫不出的東西，例如 `-0`）。 */
function body(events: readonly (Record<string, unknown> | string)[]): string {
  return events
    .map(
      (event, seq) =>
        `${typeof event === 'string' ? event : JSON.stringify({ seq, time: 1, ...event })}\n`,
    )
    .join('');
}

async function freshDirectory(): Promise<string> {
  return temps.tempDir('nexus-1549-');
}

/**
 * 手寫一份舊版本（{@link LEGACY_TWO_FILE_FORMAT_VERSION}）的世代檔會話：第一行 header 行，之後是一行一筆的日誌（{@link body}）。
 * `header` 蓋掉預設的任何一格（版本除外：比這一版新的用 {@link writtenGeneration}）。
 */
async function written(
  events: readonly (Record<string, unknown> | string)[],
  header: Record<string, unknown> = {},
): Promise<string> {
  const directory = await freshDirectory();
  await writeGenerationFile(directory, 'a', LEGACY_TWO_FILE_FORMAT_VERSION, body(events), header);
  return directory;
}

/** 手寫一份世代檔：會話目錄裡的 `session.v<version>.jsonl`，第一行是 header 行，之後同 {@link body}。 */
async function writtenGeneration(
  version: number,
  events: readonly (Record<string, unknown> | string)[],
  header: Record<string, unknown> = {},
): Promise<string> {
  const directory = await freshDirectory();
  await writeGenerationFile(directory, 'a', version, body(events), header);
  return directory;
}

const usage = { type: 'model/usage', data: {} };
const turnEnd = { type: 'turn/end', data: {} };

/** 兩條讀路徑各走一次（唯讀打開後讀本文、續接），依序交出各自拋出的錯，沒拋就是 `undefined`。 */
async function failures(directory: string): Promise<unknown[]> {
  const store = openJsonlSessionStore({ directory });
  const caught = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  return [
    await caught((async () => (await store.open('a', 'read')).read())()),
    await caught(store.resume('a').then((resumed) => resumed.stored.close())),
  ];
}

/** 兩條讀路徑各讀回幾筆。 */
async function lengths(directory: string): Promise<number[]> {
  const store = openJsonlSessionStore({ directory });
  const read = await (await store.open('a', 'read')).read();
  const resumed = await store.resume('a');
  await resumed.stored.close();
  return [read.length, resumed.events.length];
}

describe('N0556 讀盤逐行的信封', () => {
  const broken: [string, Record<string, unknown>, string][] = [
    ['A time 是小數', { type: 'turn/start', time: 1.5, data: {} }, 'time'],
    ['B 少了 data', { type: 'model/usage' }, 'data'],
    ['C ignorable 是 false', { type: 'model/usage', ignorable: false, data: {} }, 'ignorable'],
    ['多一個鍵 foo', { type: 'model/usage', data: {}, foo: 1 }, 'foo'],
  ];

  it.each(broken)(
    '%s，後面還有收尾：唯讀打開與續接都拒成 SessionCorruptionError，訊息帶第幾行與哪一格',
    async (_name, bad, cell) => {
      const directory = await written([usage, bad, turnEnd]);
      for (const error of await failures(directory)) {
        expect(error).toBeInstanceOf(SessionCorruptionError);
        expect((error as Error).message).toContain('第 3 行');
        expect((error as Error).message).toContain(cell);
      }
    },
  );

  it.each(broken)(
    '%s，在尾巴：當撕裂的尾巴丟掉，兩條路徑都只讀回前面那一筆',
    async (_name, bad) => {
      expect(await lengths(await written([usage, bad]))).toEqual([1, 1]);
    },
  );

  it('time 是 -0（JSON.parse 讀得出、JSON.stringify 寫不出）：後面還有收尾就拒', async () => {
    const directory = await written([
      '{"type":"model/usage","seq":0,"time":-0,"data":{}}',
      turnEnd,
    ]);
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain('第 2 行的 time');
    }
  });

  it('seq 的形狀讀盤不驗，交給連續性：-0 等於 0 讀得出，要到建 seed 才拒', async () => {
    const directory = await written(['{"type":"model/usage","seq":-0,"time":1,"data":{}}', usage]);
    expect(await lengths(directory)).toEqual([2, 2]);
    const { events, stored } = await openJsonlSessionStore({ directory }).resume('a');
    await stored.close();
    expect(() => new SessionLog('a', { seed: events })).toThrow(TypeError);
  });

  describe('E2 離線掃描照 header 的版本分流（PM 裁決 issuecomment-6354566852）', () => {
    const badTime = { type: 'model/usage', time: 1.5, data: {} };

    it('E2a 不是 newer 的檔信封壞了：記成讀不了，同 header 那一側', async () => {
      const directory = await written([usage, badTime]);
      const { logs, unreadable } = await readSessionLogs([directory]);
      expect(logs).toHaveLength(0);
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]?.reason).toContain('第 3 行的 time');
    });

    it('E2b newer 的檔：帶這一版不合格的信封也照讀', async () => {
      const directory = await writtenGeneration(SESSION_LOG_FORMAT_VERSION + 1, [usage, badTime]);
      const { logs, unreadable } = await readSessionLogs([directory]);
      expect(unreadable).toHaveLength(0);
      expect(logs[0]?.events).toHaveLength(2);
    });

    it('E2 parseJsonlSessionBody 本身：newerFormat 才不驗', () => {
      const body = Buffer.from(`${JSON.stringify({ seq: 0, ...badTime })}\n`);
      const options = { acceptUnknownEvents: true, recovery: 'strict' } as const;
      expect(
        parseJsonlSessionBody('a', body, { ...options, newerFormat: true }).events,
      ).toHaveLength(1);
      expect(() => parseJsonlSessionBody('a', body, { ...options, newerFormat: false })).toThrow(
        /time/,
      );
    });
  });
});

/** 嵌入身分開的 thread 的 header 兩格。 */
const ORIGIN = { embedder: 'crm', loginSessionSha256: 'a'.repeat(64) };
const OWNED = { profile: 'embed', owner: { userId: 'u' }, embedOrigin: ORIGIN };

describe('header', () => {
  it('嵌入身分開的：owner、embedOrigin、profile 三格一起，讀得出', async () => {
    const directory = await written([usage], OWNED);
    expect(await lengths(directory)).toEqual([1, 1]);
  });

  it('帳號開的：只有 owner、沒有 embedOrigin 與 profile，讀得出（#3755）', async () => {
    const directory = await written([usage], { owner: { userId: 'acct-1' } });
    expect(await lengths(directory)).toEqual([1, 1]);
  });

  it.each([
    ['createdAt 是 -1', { createdAt: -1 }, 'createdAt'],
    ['cwd 是相對路徑', { cwd: 'relative/dir' }, 'cwd'],
    ['多一個沒人寫過的鍵 foo', { foo: 1 }, 'foo'],
    ['profile 不是 embed（#2367 只寫 embed）', { profile: 'full' }, 'profile'],
    [
      'profile: embed 的 owner 沒有 embedOrigin（#2370）',
      { profile: 'embed', owner: { userId: 'u' } },
      'owner',
    ],
    ['embedOrigin 沒有 owner', { profile: 'embed', embedOrigin: ORIGIN }, 'owner'],
    [
      '帳號的 owner 帶了 profile: embed 以外的 profile',
      { profile: 'full', owner: { userId: 'u' } },
      'profile',
    ],
    ['owner 沒有 profile: embed', { owner: { userId: 'u' }, embedOrigin: ORIGIN }, 'profile'],
    ['owner 的 userId 是空字串', { ...OWNED, owner: { userId: '' } }, 'owner'],
    ['owner 多一個鍵', { ...OWNED, owner: { userId: 'u', name: 'x' } }, 'owner'],
    [
      'embedOrigin 的 loginSessionSha256 不是 64 個小寫十六進位',
      { ...OWNED, embedOrigin: { ...ORIGIN, loginSessionSha256: 'A'.repeat(64) } },
      'embedOrigin',
    ],
  ])('D：%s，唯讀打開與續接都拒成 SessionCorruptionError', async (_name, header, cell) => {
    const directory = await written([usage], header);
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain(cell);
    }
    expect((await openJsonlSessionStore({ directory }).list()).unreadable).toBe(1);
  });

  it('D2：acceptNewer 只放過比這一版新的，整支欄位檢查不跑；這一版的照驗', () => {
    const current = JSON.stringify({
      version: SESSION_LOG_FORMAT_VERSION,
      id: 'a',
      createdAt: 1,
      foo: 1,
    });
    expect(() => parseHeader(current)).toThrow(SessionCorruptionError);
    expect(() => parseHeader(current, { acceptNewer: true })).toThrow(SessionCorruptionError);
    // 新版的 header 不必過這一版的結構檢查：多的鍵、形狀不同的 build 都照讀。
    const newer = JSON.stringify({
      version: SESSION_LOG_FORMAT_VERSION + 1,
      id: 'a',
      createdAt: 1,
      foo: 1,
      build: 'x',
    });
    expect(parseHeader(newer, { acceptNewer: true }).storedFormatVersion).toBe(
      SESSION_LOG_FORMAT_VERSION + 1,
    );
  });

  it('順序：比這一版新、又帶這一版不認得的鍵，報的是版本太新，不是壞檔', async () => {
    const directory = await writtenGeneration(SESSION_LOG_FORMAT_VERSION + 1, [usage], { foo: 1 });
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionFormatUnsupportedError);
    }
  });
});

describe('N0785 讀回來的單筆資料規則', () => {
  it.each([
    [
      'tool/result 帶 error、isError 是 false',
      { type: 'tool/result', data: { callId: 'c', isError: false, error: { name: 'X' } } },
    ],
    [
      'request/header 帶空的 tools',
      {
        type: 'request/header',
        ignorable: true,
        data: { header: { config: {}, tools: [] }, reason: 'initial' },
      },
    ],
  ])('%s：唯讀打開與續接都拒成 SessionCorruptionError，訊息帶第幾行', async (_name, bad) => {
    const directory = await written([usage, bad]);
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain('第 2 行');
    }
  });

  it('撿回（salvage）不跑：照常交出讀得懂的', async () => {
    const bad = {
      type: 'tool/result',
      data: { callId: 'c', isError: false, error: { name: 'X' } },
    };
    const directory = await written([usage, bad]);
    const events = await (
      await openJsonlSessionStore({ directory }).open('a', 'read')
    ).read({
      salvage: true,
    });
    expect(events).toHaveLength(2);
  });

  it('壞的不進冷讀快取：同一個把手讀兩次，兩次都拒', async () => {
    const bad = {
      type: 'tool/result',
      data: { callId: 'c', isError: false, error: { name: 'X' } },
    };
    const directory = await written([usage, bad]);
    const reader = await openJsonlSessionStore({ directory }).open('a', 'read');
    await expect(reader.read()).rejects.toThrow(SessionCorruptionError);
    await expect(reader.read()).rejects.toThrow(SessionCorruptionError);
  });
});

describe('N0603 子代理目錄唯一', () => {
  const catalog = (childId: string) => ({
    type: 'subagent/catalog',
    data: { childId, callId: `call-${childId}`, mode: 'continuable' },
  });

  it('A：兩筆 childId 相同的 subagent/catalog，唯讀打開與續接都拒成 SessionCorruptionError', async () => {
    const directory = await written([usage, catalog('kid'), catalog('other'), catalog('kid')]);
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain('第 4 行');
      expect((error as Error).message).toContain('kid');
    }
  });

  it('childId 不是字串也拒', async () => {
    const directory = await written([
      usage,
      { type: 'subagent/catalog', data: { callId: 'c', mode: 'continuable' } },
    ]);
    for (const error of await failures(directory)) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain('第 2 行');
      expect((error as Error).message).toContain('childId');
    }
  });

  /** 停在派出之後（沒有工具結果）的一顆目錄，`data` 蓋掉合法的預設格。 */
  const dispatched = (data: Record<string, unknown>, toolCallId: unknown = 'c') => [
    { type: 'turn/start', data: { kind: 'message', text: '嗨' } },
    { type: 'tool/call', data: { callId: toolCallId, name: 'task', arguments: '{}' } },
    { type: 'subagent/catalog', data: { childId: 'kid', callId: 'c', mode: 'one-shot', ...data } },
  ];

  it.each([
    ['mode 是認不得的值', { mode: 'external' }, 'mode'],
    ['沒有 mode', { mode: undefined }, 'mode'],
    ['沒有 callId', { callId: undefined }, 'callId'],
    ['callId 是物件', { callId: {} }, 'callId'],
    ['callId 是陣列', { callId: ['c'] }, 'callId'],
  ])(
    '%s：唯讀打開與續接都拒成 SessionCorruptionError，訊息帶行號與哪一格',
    async (_n, data, cell) => {
      const errors = await failures(await written(dispatched(data)));
      expect(errors).toHaveLength(2);
      for (const error of errors) {
        expect(error).toBeInstanceOf(SessionCorruptionError);
        expect((error as Error).message).toContain('第 3 行');
        expect((error as Error).message).toContain(cell);
      }
    },
  );

  it.each([
    ['callId 是數字', { callId: 7 }],
    ['callId 是布林', { callId: true }],
    ['callId 是 null', { callId: null }],
    ['mode 是 one-shot', { mode: 'one-shot' }],
    ['mode 是 continuable', { mode: 'continuable' }],
  ])('%s：照常讀回', async (_n, data) => {
    // 供應端給非字串的呼叫 id 時，`tool/call` 那一顆寫的是同一個值。
    const events = dispatched(data, 'callId' in data ? data.callId : 'c');
    expect(await failures(await written(events))).toEqual([undefined, undefined]);
  });

  it('切點之前（分叉繼承來的）的壞目錄不掃', async () => {
    const directory = await written(
      [
        ...dispatched({ mode: 'external', callId: {} }),
        { type: 'session/end-seed', data: { inherited: true } },
      ],
      { isSeeded: true },
    );
    expect(await failures(directory)).toEqual([undefined, undefined]);
  });

  it('不同的 childId 照常讀回；撿回不跑這一條', async () => {
    const ok = await written([catalog('one'), catalog('two')]);
    expect(await failures(ok)).toEqual([undefined, undefined]);
    const duplicated = await written([catalog('kid'), catalog('kid')]);
    const salvaged = await (
      await openJsonlSessionStore({ directory: duplicated }).open('a', 'read')
    ).read({
      salvage: true,
    });
    expect(salvaged).toHaveLength(2);
  });
});

describe('#1597 事件之間的關係', () => {
  const turnStart = { type: 'turn/start', data: { kind: 'message', text: '嗨' } };
  const call = (callId: string) => ({
    type: 'tool/call',
    data: { callId, name: 'echo', arguments: '{}' },
  });
  const result = (callId: string, extra: Record<string, unknown> = {}) => ({
    type: 'tool/result',
    data: { callId, isError: false, ...extra },
  });
  const endSeed = { type: 'session/end-seed', data: {} };
  const retry = (retryId: string, n: number) => ({
    type: 'llm/retry',
    data: { retryId, retry: n, maxRetries: 3, failure: { message: 'x', code: 'RATE_LIMIT' } },
  });
  const retryStarted = (retryId: string, n: number) => ({
    type: 'llm/retry-started',
    data: { retryId, retry: n, waitedMs: 10 },
  });
  const title = (messageSeqs: unknown, kind = 'fallback') => ({
    type: 'session/title',
    data: { title: 't', messageSeqs, source: { kind } },
  });

  /** 兩條讀路徑都拒成 `SessionCorruptionError`，訊息帶第幾行與（core 那幾條的）規則名。 */
  async function expectRejected(
    events: readonly Record<string, unknown>[],
    line: number,
    rule: string,
  ): Promise<void> {
    const errors = await failures(await written(events));
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      expect((error as Error).message).toContain(`第 ${line} 行`);
      expect((error as Error).message).toContain(rule);
    }
  }

  it.each([
    ['turn/end 前面沒有 turn/start', [usage, turnEnd], 2, 'turn-not-open'],
    ['turn/start 疊在開著的輪上', [turnStart, turnStart], 2, 'turn-overlap'],
    [
      'interrupt/raised 落在輪外',
      [{ type: 'interrupt/raised', data: { interrupts: [] } }],
      1,
      'interrupt-outside-turn',
    ],
    [
      'model/end 沒有 model/start',
      [turnStart, { type: 'model/end', data: {} }],
      2,
      'model-end-without-start',
    ],
    [
      'modelCall 指不到 model/start',
      [turnStart, { type: 'model/usage', data: { modelCall: 7 } }],
      2,
      'model-call-unknown',
    ],
    [
      'tool/result 的 callId 沒有 tool/call',
      [turnStart, call('a'), result('b')],
      3,
      'tool-result-without-call',
    ],
    [
      'llm/retry-started 沒有排定過',
      [turnStart, { type: 'model/start', data: {} }, retryStarted('r', 1)],
      3,
      'retry-started-unscheduled',
    ],
    [
      'llm/retry-started 同一對開跑兩次',
      [
        turnStart,
        { type: 'model/start', data: {} },
        retry('r', 1),
        retryStarted('r', 1),
        retryStarted('r', 1),
      ],
      5,
      'retry-started-unscheduled',
    ],
    [
      'llm/retry 跳號',
      [turnStart, { type: 'model/start', data: {} }, retry('r', 1), retry('r', 3)],
      4,
      'retry-chain',
    ],
    [
      'llm/retry 不從 1 起',
      [turnStart, { type: 'model/start', data: {} }, retry('r', 2)],
      3,
      'retry-chain',
    ],
  ] as const)('C：%s，拒開', async (_name, events, line, rule) => {
    await expectRejected(events, line, rule);
  });

  it.each([
    ['自動標題沒有來源', [turnStart, title([])], 2, 'messageSeqs 要恰好在使用者改名時是空的'],
    [
      '使用者改名卻帶來源',
      [turnStart, title([0], 'user')],
      2,
      'messageSeqs 要恰好在使用者改名時是空的',
    ],
    ['來源指到不是人話的那一顆', [turnStart, usage, title([1])], 3, '不是更早、不重複的人話'],
    ['來源指到後面', [title([1]), turnStart], 1, '不是更早、不重複的人話'],
    ['來源重複', [turnStart, title([0, 0])], 2, '不是更早、不重複的人話'],
  ] as const)('C：標題的來源（harness 驗）%s，拒開', async (_name, events, line, problem) => {
    await expectRejected(events, line, problem);
  });

  it('合規的序列照常讀回：重試配對、使用者改名、回答過的工具', async () => {
    const directory = await written([
      turnStart,
      title([0]),
      { type: 'model/start', data: {} },
      { type: 'model/end', data: { modelCall: 2 } },
      retry('r', 1),
      retryStarted('r', 1),
      { type: 'model/start', data: {} },
      { type: 'model/end', data: { modelCall: 6 } },
      call('a'),
      result('a'),
      turnEnd,
      title([], 'user'),
    ]);
    expect(await failures(directory)).toEqual([undefined, undefined]);
  });

  it('B：#934 之前續接過的「開著的輪＋end-seed」，補結接在 end-seed 後面（#721 carried），照常讀回', async () => {
    const directory = await written([turnStart, call('a'), endSeed, result('a'), turnEnd]);
    expect(await failures(directory)).toEqual([undefined, undefined]);
    expect(await lengths(directory)).toEqual([5, 5]);
  });

  it('B 的反面：輪已收的 end-seed 清掉沒配到的 call，之後的結果配不到就拒', async () => {
    await expectRejected(
      [turnStart, call('a'), turnEnd, endSeed, result('a')],
      5,
      'tool-result-without-call',
    );
  });

  it('end-seed 之後的新一輪不算疊在上一個行程沒收的輪上', async () => {
    const directory = await written([turnStart, endSeed, turnStart, turnEnd]);
    expect(await failures(directory)).toEqual([undefined, undefined]);
  });

  it('D：沒有 tool/call 的 TOOL_NOT_STARTED 合成結果照常讀回', async () => {
    const directory = await written([
      turnStart,
      result('ghost', {
        isError: true,
        error: { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED, message: 'x' },
      }),
      turnEnd,
    ]);
    expect(await failures(directory)).toEqual([undefined, undefined]);
  });

  it('data 的形狀不對（null、callId 不是字串）拒成 SessionCorruptionError，不漏出 TypeError', async () => {
    for (const data of [null, { callId: 3, isError: false }]) {
      const errors = await failures(await written([turnStart, { type: 'tool/result', data }]));
      for (const error of errors) expect(error).toBeInstanceOf(SessionCorruptionError);
    }
  });

  it('撿回（salvage）不跑關係驗證：照常交出讀得懂的', async () => {
    const directory = await written([usage, turnEnd]);
    const salvaged = await (
      await openJsonlSessionStore({ directory }).open('a', 'read')
    ).read({
      salvage: true,
    });
    expect(salvaged).toHaveLength(2);
  });
});
