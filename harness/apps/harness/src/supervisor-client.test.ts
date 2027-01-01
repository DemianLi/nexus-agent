import { randomInt } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { SupervisorClient, SupervisorGoneError } from './supervisor-client.js';
import {
  decodeFrontRequest,
  encodeFrontEvent,
  encodeFrontRequest,
  frame,
  MAX_FRAME,
  PROTOCOL_VERSION,
  takeFrames,
  type DeathCause,
  type FrontEvent,
  type FrontRequest,
  type UnknownOutcomeResult,
} from './supervisor-protocol.js';

vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomInt: vi.fn(crypto.randomInt) };
});

/** 接下來幾次亂數照這幾個給。 */
function draw(...values: number[]): void {
  const mocked = vi.mocked(randomInt as (max: number) => number);
  for (const value of values) mocked.mockReturnValueOnce(value);
}

const TOKEN = '00112233445566778899aabbccddeeff';

interface HarnessOptions {
  readonly onStopAdmission?: () => void;
  /** 先替監督行程送一顆版本相等的 `hello`；預設送。 */
  readonly hello?: boolean;
}

/** `sent` 不含前台一起來就送的那顆 `hello`，`raw` 含。 */
function harness(
  onDown?: (threadId: string, cause: DeathCause, socket?: string) => void,
  options: HarnessOptions = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  let pending = Buffer.alloc(0);
  const raw: FrontRequest[] = [];
  const sent: FrontRequest[] = [];
  const warnings: string[] = [];
  output.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = Buffer.from(taken.rest);
    for (const payload of taken.frames) {
      const request = decodeFrontRequest(payload);
      raw.push(request);
      if (request.type !== 'hello') sent.push(request);
    }
  });
  const client = new SupervisorClient({
    input,
    output,
    ...(onDown && { onDown }),
    ...(options.onStopAdmission && { onStopAdmission: options.onStopAdmission }),
    warn: (message) => warnings.push(message),
  });
  if (options.hello !== false) {
    input.write(
      frame(encodeFrontEvent({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN })),
    );
  }
  return {
    client,
    raw,
    sent,
    warnings,
    emit(event: FrontEvent) {
      input.write(frame(encodeFrontEvent(event)));
    },
    emitRaw(bytes: Buffer) {
      input.write(bytes);
    },
    end() {
      input.end();
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('SupervisorClient', () => {
  it('ensure 送出要求，up 回來就了結並記進行程表', async () => {
    const h = harness();
    const ensured = h.client.ensure('t1', 'run');
    await tick();
    expect(h.sent).toEqual([{ type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false }]);
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await expect(ensured).resolves.toEqual({ type: 'up', socket: '/run/c1.sock' });
    expect(h.client.socketOf('t1')).toBe('/run/c1.sock');
  });

  it('同一條 thread 同時等的，一則回答全部了結；run 升級只多送一次', async () => {
    const h = harness();
    const a = h.client.ensure('t1', 'read-only');
    const b = h.client.ensure('t1', 'read-only');
    const c = h.client.ensure('t1', 'run');
    const d = h.client.ensure('t1', 'run');
    await tick();
    expect(h.sent).toEqual([
      { type: 'ensure', threadId: 't1', open: 'read-only', sharedRoot: false },
      { type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false },
    ]);
    h.emit({ type: 'capacity', threadId: 't1', current: 4, limit: 4 });
    const outcome = { type: 'capacity', current: 4, limit: 4 };
    await expect(Promise.all([a, b, c, d])).resolves.toEqual([outcome, outcome, outcome, outcome]);
  });

  it('down(evicted) 不了結在等的：接著的 up 才是回答', async () => {
    const downs: [string, DeathCause, string | undefined][] = [];
    const h = harness((threadId, cause, socket) => downs.push([threadId, cause, socket]));
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    let settled = false;
    const ensured = h.client.ensure('t1', 'run').finally(() => {
      settled = true;
    });
    h.emit({ type: 'down', threadId: 't1', cause: 'evicted' });
    await tick();
    expect(settled).toBe(false);
    expect(h.client.socketOf('t1')).toBeUndefined();
    expect(downs).toEqual([['t1', 'evicted', '/run/c1.sock']]);
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c2.sock' });
    await expect(ensured).resolves.toEqual({ type: 'up', socket: '/run/c2.sock' });
  });

  it('其他死因的 down 了結在等的', async () => {
    const h = harness();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await expect(ensured).resolves.toEqual({ type: 'down', cause: 'crash' });
  });

  it('舊 thread 的 sharedRoot：升成 run 與 down 之後重送的那一框照帶', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    void h.client.ensure('t1', 'read-only', undefined, true);
    void h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    expect(h.sent.map((r) => r.type === 'ensure' && [r.open, r.sharedRoot])).toEqual([
      ['read-only', true],
      ['run', true],
      ['run', true],
    ]);
  });

  it('舊行程的 down 在 ensure 之後才到：不了結、重送一次 ensure，接著的 up 才是回答', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    let settled = false;
    const ensured = h.client.ensure('t1', 'run').finally(() => {
      settled = true;
    });
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    expect(settled).toBe(false);
    expect(h.sent).toEqual([
      { type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false },
      { type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false },
    ]);
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c2.sock' });
    await expect(ensured).resolves.toEqual({ type: 'up', socket: '/run/c2.sock' });
    expect(h.client.socketOf('t1')).toBe('/run/c2.sock');
  });

  it('重送過一次就不再重送：接著又來的 down 了結', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    h.emit({ type: 'down', threadId: 't1', cause: 'memory' });
    await expect(ensured).resolves.toEqual({ type: 'down', cause: 'memory' });
    expect(h.sent).toHaveLength(2);
  });

  it('重送之後新行程的第一顆 down 再重送一次，第二顆才了結', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c2.sock' });
    await expect(ensured).resolves.toEqual({ type: 'up', socket: '/run/c2.sock' });
    const again = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    expect(h.sent).toHaveLength(4);
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await expect(again).resolves.toEqual({ type: 'down', cause: 'crash' });
    expect(h.sent).toHaveLength(4);
  });

  it('送 ensure 時表上沒有這條（沒見過 up）：down 是真的回答，當場了結、不重送', async () => {
    const h = harness();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await expect(ensured).resolves.toEqual({ type: 'down', cause: 'crash' });
    expect(h.sent).toHaveLength(1);
  });

  it('down(shutdown) 了結、不重送', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'shutdown' });
    await expect(ensured).resolves.toEqual({ type: 'down', cause: 'shutdown' });
    expect(h.sent).toHaveLength(1);
  });

  it('down(evicted) 之後表上已無此條的 down：了結，只送過一則 ensure', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'evicted' });
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await expect(ensured).resolves.toEqual({ type: 'down', cause: 'crash' });
    expect(h.sent).toHaveLength(1);
  });

  it('down(evicted) 不重送：監督行程自己會排隊重起', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    void h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'evicted' });
    await tick();
    expect(h.sent).toHaveLength(1);
  });

  it('只讀的 ensure 之後併進一個 run 的，重送的那則帶 run', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    void h.client.ensure('t1', 'read-only');
    void h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    expect(h.sent).toEqual([
      { type: 'ensure', threadId: 't1', open: 'read-only', sharedRoot: false },
      { type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false },
      { type: 'ensure', threadId: 't1', open: 'run', sharedRoot: false },
    ]);
  });

  it('重送之後併進來的等待：下一顆 down 一起了結，不再重送', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const first = h.client.ensure('t1', 'read-only');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    const second = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { type: 'down', cause: 'crash' },
      { type: 'down', cause: 'crash' },
    ]);
    expect(h.sent.filter((request) => request.type === 'ensure')).toHaveLength(3);
  });

  it('重送之後控制通道斷了：在等的照舊以 SupervisorGoneError 拒絕', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const ensured = h.client.ensure('t1', 'run');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    h.end();
    await expect(ensured).rejects.toBeInstanceOf(SupervisorGoneError);
  });

  it('重送之後請求斷了：那個等待拿掉，之後的 up 只更新行程表', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    const controller = new AbortController();
    const ensured = h.client.ensure('t1', 'run', controller.signal);
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    controller.abort(new Error('client gone'));
    await expect(ensured).rejects.toThrow('client gone');
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c2.sock' });
    await tick();
    expect(h.client.socketOf('t1')).toBe('/run/c2.sock');
  });

  it('沒人要的 up（前台重啟後的重建）也進行程表', async () => {
    const h = harness();
    h.emit({ type: 'up', threadId: 'a', socket: '/run/c1.sock' });
    h.emit({ type: 'up', threadId: 'b', socket: '/run/c2.sock' });
    await tick();
    expect(h.client.liveThreads()).toEqual(['a', 'b']);
  });

  it('請求斷了就不等；回答照樣更新行程表', async () => {
    const h = harness();
    const controller = new AbortController();
    const ensured = h.client.ensure('t1', 'run', controller.signal);
    controller.abort(new Error('client gone'));
    await expect(ensured).rejects.toThrow('client gone');
    h.emit({ type: 'up', threadId: 't1', socket: '/run/c1.sock' });
    await tick();
    expect(h.client.socketOf('t1')).toBe('/run/c1.sock');
  });

  it('控制通道斷了：在等的與之後的都丟 SupervisorGoneError', async () => {
    const h = harness();
    const ensured = h.client.ensure('t1', 'run');
    h.end();
    await expect(ensured).rejects.toBeInstanceOf(SupervisorGoneError);
    await expect(h.client.ensure('t2', 'run')).rejects.toBeInstanceOf(SupervisorGoneError);
  });

  it('approve 各帶自己的號，只有同號的 approved 了結它', async () => {
    const h = harness();
    const settled: string[] = [];
    const first = h.client.approve('t1', 'i-1').then(() => settled.push('first'));
    const second = h.client.approve('t1', 'i-2').then(() => settled.push('second'));
    await tick();
    expect(h.sent).toEqual([
      {
        type: 'approve',
        request: 1,
        threadId: 't1',
        interruptId: 'i-1',
        answer: { kind: 'approval' },
      },
      {
        type: 'approve',
        request: 2,
        threadId: 't1',
        interruptId: 'i-2',
        answer: { kind: 'approval' },
      },
    ]);
    h.emit({ type: 'approved', request: 2, receipt: { kind: 'approval' } });
    await second;
    expect(settled).toEqual(['second']);
    h.emit({ type: 'approved', request: 1, receipt: { kind: 'approval' } });
    await first;
  });

  it('編出來超過一框的 approve 不送、丟錯；剛好一框的照送（超框的監督行程會殺掉前台）', async () => {
    const h = harness();
    const overhead = encodeFrontRequest({
      type: 'approve',
      request: 1,
      threadId: 't1',
      interruptId: '',
      answer: { kind: 'approval' },
    }).length;
    await expect(h.client.approve('t1', 'x'.repeat(MAX_FRAME - overhead + 1))).rejects.toThrow(
      '超過一框',
    );
    await expect(h.client.approve('長'.repeat(MAX_FRAME / 2), 'i')).rejects.toThrow('超過一框');
    await tick();
    expect(h.sent).toEqual([]);
    expect(h.warnings).toHaveLength(2);
    expect(h.warnings.join('')).not.toContain('xx');

    const fits = 'x'.repeat(MAX_FRAME - overhead);
    void h.client.approve('t1', fits).catch(() => undefined);
    await tick();
    expect(h.sent.map((request) => request.type)).toEqual(['approve']);
  });

  it('超框而拒絕的 approve 收掉自己：abort 監聽拆了，之後的 down 找不到它（#4261）', async () => {
    const h = harness();
    const controller = new AbortController();
    await expect(h.client.approve('t1', 'x'.repeat(MAX_FRAME), controller.signal)).rejects.toThrow(
      '超過一框',
    );
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await tick();
    expect(removed).not.toHaveBeenCalled();
  });

  it('那條 thread 先 down 的 approve 丟錯，別條的照等', async () => {
    const h = harness();
    const gone = h.client.approve('t1', 'i-1');
    const kept = h.client.approve('t2', 'i-2');
    const rejected = expect(gone).rejects.toThrow('crash');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await rejected;
    h.emit({ type: 'approved', request: 2, receipt: { kind: 'approval' } });
    await kept;
  });

  it('沒記到的 approved 讓那顆 approve 丟錯', async () => {
    const h = harness();
    const rejected = expect(h.client.approve('t1', 'i-1')).rejects.toThrow('沒有可記');
    h.emit({ type: 'approved', request: 1, receipt: { kind: 'none' } });
    await rejected;
  });

  it('逐出的 down 也讓那條 thread 在等的 approve 丟錯', async () => {
    const h = harness();
    const rejected = expect(h.client.approve('t1', 'i-1')).rejects.toThrow('evicted');
    h.emit({ type: 'down', threadId: 't1', cause: 'evicted' });
    await rejected;
  });

  it('approve：請求斷了就不等；控制通道斷了丟 SupervisorGoneError', async () => {
    const h = harness();
    const controller = new AbortController();
    const aborted = h.client.approve('t1', 'i-1', controller.signal);
    controller.abort(new Error('client gone'));
    await expect(aborted).rejects.toThrow('client gone');
    h.emit({ type: 'approved', request: 1, receipt: { kind: 'approval' } });
    h.emit({ type: 'approved', request: 1, receipt: { kind: 'none' } });
    await tick();
    expect(h.warnings).toEqual([]);
    await expect(h.client.approve('t1', 'i-2', controller.signal)).rejects.toThrow('client gone');
    const waiting = expect(h.client.approve('t1', 'i-3')).rejects.toBeInstanceOf(
      SupervisorGoneError,
    );
    h.end();
    await waiting;
    await expect(h.client.approve('t1', 'i-4')).rejects.toBeInstanceOf(SupervisorGoneError);
  });

  const redo = (question: string) =>
    ({
      kind: 'unknown-outcome',
      question,
      answers: [{ log: 'l', seq: 3, choice: 'redo' }],
    }) as const;
  const outcome = (question: string, result: UnknownOutcomeResult) =>
    ({ kind: 'unknown-outcome', question, result }) as const;

  const requestOf = (h: ReturnType<typeof harness>, at: number): number =>
    (h.sent[at] as Extract<FrontRequest, { type: 'approve' }>).request;

  it('抽到還在等的號就重抽；一般核准也跳過被佔的號：每一則都等得到自己的回條', async () => {
    const h = harness();
    draw(2, 2, 1, 9);
    const first = h.client.answer('t1', 'i', redo('q'));
    const approved = h.client.approve('t1', 'i');
    const second = h.client.answer('t1', 'i', redo('q'));
    const later = h.client.approve('t1', 'i');
    await tick();
    const numbers = h.sent.map((_request, at) => requestOf(h, at));
    expect(numbers).toEqual([2, 1, 9, 3]);
    h.emit({ type: 'approved', request: 9, receipt: outcome('q', { type: 'repeated' }) });
    h.emit({ type: 'approved', request: 2, receipt: outcome('q', { type: 'recorded' }) });
    for (const request of [1, 3]) {
      h.emit({ type: 'approved', request, receipt: { kind: 'approval' } });
    }
    expect(await Promise.all([first, second])).toEqual([
      { type: 'recorded' },
      { type: 'repeated' },
    ]);
    await Promise.all([approved, later]);
    expect(h.warnings).toEqual([]);
  });

  it('前台重起：上一個前台同一題的 recorded 轉到這一個，不算這一份的', async () => {
    const before = harness();
    void before.client.answer('t1', 'i', redo('q')).catch(() => undefined);
    await tick();
    const after = harness();
    const settled: UnknownOutcomeResult[] = [];
    const answered = after.client
      .answer('t1', 'i', redo('q'))
      .then((result) => settled.push(result));
    await tick();
    after.emit({
      type: 'approved',
      request: requestOf(before, 0),
      receipt: outcome('q', { type: 'recorded' }),
    });
    await tick();
    expect(settled).toEqual([]);
    const late = { type: 'answered', choices: ['stop'] } as const;
    after.emit({ type: 'approved', request: requestOf(after, 0), receipt: outcome('q', late) });
    await answered;
    expect(settled).toEqual([late]);
  });

  it.each<UnknownOutcomeResult>([
    { type: 'recorded' },
    { type: 'repeated' },
    { type: 'answered', choices: ['stop'] },
    { type: 'stale' },
  ])('answer 送出整份回答，回組合行程的結果：$type', async (result) => {
    const h = harness();
    const answered = h.client.answer('t1', 'i-1', redo('q'));
    await tick();
    expect(h.sent).toEqual([
      {
        type: 'approve',
        request: expect.any(Number) as number,
        threadId: 't1',
        interruptId: 'i-1',
        answer: redo('q'),
      },
    ]);
    h.emit({ type: 'approved', request: requestOf(h, 0), receipt: outcome('q', result) });
    expect(await answered).toEqual(result);
  });

  it('answer：沒有可記的組合行程、那條 thread 先 down、控制通道斷了都丟錯', async () => {
    const h = harness();
    const none = expect(h.client.answer('t1', 'i', redo('q'))).rejects.toThrow('沒有可記');
    await tick();
    h.emit({ type: 'approved', request: requestOf(h, 0), receipt: { kind: 'none' } });
    await none;
    const down = expect(h.client.answer('t1', 'i', redo('q'))).rejects.toThrow('crash');
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    await down;
    const gone = expect(h.client.answer('t1', 'i', redo('q'))).rejects.toBeInstanceOf(
      SupervisorGoneError,
    );
    h.end();
    await gone;
  });

  it('回條的種類或問題對不上在等的那一則：不了結它，記一行警告；對的到了照樣了結', async () => {
    const h = harness();
    const settled: string[] = [];
    const approved = h.client.approve('t1', 'i-1').then(() => settled.push('approve'));
    const answered = h.client.answer('t1', 'i-2', redo('q')).then(() => settled.push('answer'));
    const recorded = { type: 'recorded' } as const;
    await tick();
    const second = requestOf(h, 1);
    h.emit({ type: 'approved', request: 1, receipt: outcome('q', recorded) });
    h.emit({ type: 'approved', request: second, receipt: { kind: 'approval' } });
    h.emit({ type: 'approved', request: second, receipt: outcome('other', recorded) });
    await tick();
    expect(settled).toEqual([]);
    expect(h.warnings).toHaveLength(3);
    h.emit({ type: 'approved', request: second, receipt: outcome('q', recorded) });
    h.emit({ type: 'approved', request: 1, receipt: { kind: 'approval' } });
    await Promise.all([approved, answered]);
    expect(h.warnings).toHaveLength(3);
  });

  it('nextDown：只有那條的下一次 down 了結，逐出的也算；之前的不算', async () => {
    const { client, emit } = harness();
    emit({ type: 'up', threadId: 'a', socket: '/s/a' });
    emit({ type: 'down', threadId: 'a', cause: 'crash' });
    await tick();
    let settled = 0;
    const signal = new AbortController().signal;
    const down = client.nextDown('a', signal).then(() => (settled += 1));
    emit({ type: 'down', threadId: 'b', cause: 'crash' });
    await tick();
    expect(settled).toBe(0);
    emit({ type: 'down', threadId: 'a', cause: 'evicted' });
    await down;
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('nextDown：signal 中止以它的原因拒絕；控制通道斷了丟 SupervisorGoneError，之後的也是', async () => {
    const { client, end } = harness();
    const stop = new AbortController();
    const stopped = expect(client.nextDown('a', stop.signal)).rejects.toThrow('不等了');
    stop.abort(new Error('不等了'));
    await stopped;
    await expect(client.nextDown('a', stop.signal)).rejects.toThrow('不等了');
    const { signal } = new AbortController();
    const waiting = expect(client.nextDown('a', signal)).rejects.toThrow(SupervisorGoneError);
    end();
    await waiting;
    await expect(client.nextDown('a', signal)).rejects.toThrow(SupervisorGoneError);
  });

  it('一框拆成好幾段送來也解得開', async () => {
    const input = new PassThrough();
    const client = new SupervisorClient({ input, output: new PassThrough() });
    const bytes = Buffer.concat([
      frame(encodeFrontEvent({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN })),
      frame(encodeFrontEvent({ type: 'up', threadId: 't1', socket: '/run/c1.sock' })),
    ]);
    for (const byte of bytes) input.write(Buffer.from([byte]));
    await tick();
    expect(client.hostToken).toBe(TOKEN);
    expect(client.socketOf('t1')).toBe('/run/c1.sock');
  });
});

describe('hello', () => {
  it('一建構就先送自己的 hello；監督行程的 hello 帶來 token', async () => {
    const h = harness(undefined, { hello: false });
    await tick();
    expect(h.raw).toEqual([{ type: 'hello', version: PROTOCOL_VERSION }]);
    expect(h.client.hostToken).toBeUndefined();
    h.emit({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN });
    await tick();
    expect(h.client.hostToken).toBe(TOKEN);
  });

  it.each<[string, FrontEvent]>([
    ['不是 hello', { type: 'up', threadId: 't1', socket: '/run/c1.sock' }],
    ['版本不對', { type: 'hello', version: PROTOCOL_VERSION + 1, token: TOKEN }],
  ])('第一框%s：控制通道當成斷了', async (_name, first) => {
    const h = harness(undefined, { hello: false });
    const ensured = h.client.ensure('t1', 'run');
    h.emit(first);
    await expect(ensured).rejects.toBeInstanceOf(SupervisorGoneError);
    expect(h.client.socketOf('t1')).toBeUndefined();
    expect(h.client.hostToken).toBeUndefined();
    expect(h.warnings).toEqual([expect.stringContaining('第一框不是')]);
  });

  it('第一框解不開：控制通道當成斷了', async () => {
    const h = harness(undefined, { hello: false });
    const ensured = h.client.ensure('t1', 'run');
    h.emitRaw(frame(Buffer.from([0x7f])));
    await expect(ensured).rejects.toBeInstanceOf(SupervisorGoneError);
    expect(h.warnings).toEqual([expect.stringContaining('第一框解不開')]);
  });

  it('之後又來的 hello 不換 token、記一行', async () => {
    const h = harness();
    h.emit({ type: 'hello', version: PROTOCOL_VERSION, token: 'ffeeddccbbaa99887766554433221100' });
    await tick();
    expect(h.client.hostToken).toBe(TOKEN);
    expect(h.warnings).toEqual([expect.stringContaining('又收到一次 hello')]);
  });
});

describe('ready', () => {
  it('送一顆 ready', async () => {
    const h = harness();
    h.client.ready();
    await tick();
    expect(h.sent).toEqual([{ type: 'ready' }]);
  });
});

describe('stop-admission', () => {
  it('先停收，再回 admission-stopped', async () => {
    const order: string[] = [];
    const h = harness(undefined, { onStopAdmission: () => order.push('stopped') });
    h.emit({ type: 'stop-admission' });
    await tick();
    expect(order).toEqual(['stopped']);
    expect(h.sent).toEqual([{ type: 'admission-stopped' }]);
  });

  it('onStopAdmission 回的 Promise 落定之前不回 admission-stopped', async () => {
    let finish!: () => void;
    const h = harness(undefined, {
      onStopAdmission: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    h.emit({ type: 'stop-admission' });
    await tick();
    expect(h.sent).toEqual([]);
    finish();
    await tick();
    expect(h.sent).toEqual([{ type: 'admission-stopped' }]);
  });

  it('onStopAdmission 失敗照樣回，不讓監督行程等到逾時', async () => {
    const h = harness(undefined, {
      onStopAdmission: () => Promise.reject(new Error('關不掉')),
    });
    h.emit({ type: 'stop-admission' });
    await tick();
    expect(h.sent).toEqual([{ type: 'admission-stopped' }]);
    expect(h.warnings).toEqual([expect.stringContaining('關不掉')]);
  });

  it('沒給 onStopAdmission 也照回', async () => {
    const h = harness();
    h.emit({ type: 'stop-admission' });
    await tick();
    expect(h.sent).toEqual([{ type: 'admission-stopped' }]);
  });
});
