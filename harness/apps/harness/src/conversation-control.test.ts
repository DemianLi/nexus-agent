/**
 * 對話行程的控制面：假的 handler、PassThrough 當 stdin／stdout，
 * 監督行程那一側用 `supervisor-protocol.ts` 的編解碼。接真 handler 的閒置條件在 `conversation-idle.test.ts`。
 */

import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationControl, holdUnpersisted } from './conversation-control.js';
import { SupervisorRequestGate } from './supervisor-request-gate.js';
import type { ControlledHandler } from './conversation-control.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';
import type { ConversationCommand, ConversationReport } from './supervisor-protocol.js';

interface Harness {
  readonly control: ConversationControl;
  readonly input: PassThrough;
  /** 到目前為止 stdout 上的每一則回報，不含一起來就送的 `hello`；呼叫一次就清掉。 */
  reports(): ConversationReport[];
  /** 同 `reports`，含 `hello`。 */
  rawReports(): ConversationReport[];
  send(command: ConversationCommand): void;
  readonly state: { idle: boolean; lastActiveAt: number; ready: boolean };
  readonly opened: string[];
  stopped: number;
  ended: number;
  readonly warnings: string[];
  /** `onHostToken` 收到的。 */
  readonly tokens: string[];
  clock: number;
}

let controls: ConversationControl[] = [];

afterEach(() => {
  for (const control of controls) control.close();
  controls = [];
  vi.useRealTimers();
});

const TOKEN = '00112233445566778899aabbccddeeff';

/** `hello`：先替監督行程送一顆版本相等的 `hello`；預設送。 */
function harness(
  open: (threadId: string) => Promise<void> = async () => undefined,
  hello = true,
  requestGate?: SupervisorRequestGate,
): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  let pending: Buffer = Buffer.alloc(0);
  output.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
  });
  const h = {
    input,
    state: { idle: false, lastActiveAt: 0, ready: false },
    opened: [] as string[],
    stopped: 0,
    ended: 0,
    warnings: [] as string[],
    tokens: [] as string[],
    clock: 1_000,
  } as Omit<Harness, 'control' | 'reports' | 'rawReports' | 'send'> & Partial<Harness>;
  const handler: ControlledHandler = {
    idleState: () =>
      h.state!.ready ? { idle: h.state!.idle, lastActiveAt: h.state!.lastActiveAt } : undefined,
    open: async (threadId) => {
      h.opened!.push(threadId);
      await open(threadId);
      h.state!.ready = true;
    },
    stopAdmission: () => {
      h.stopped! += 1;
    },
  };
  const control = new ConversationControl({
    input,
    output,
    handler,
    now: () => h.clock!,
    pollMs: 3_600_000,
    heartbeatMs: 1_000,
    onEnd: () => {
      h.ended! += 1;
    },
    warn: (message) => h.warnings!.push(message),
    onHostToken: (token) => h.tokens!.push(token),
    ...(requestGate !== undefined && { requestGate }),
  });
  controls.push(control);
  const rawReports = (): ConversationReport[] => {
    const { frames, rest } = takeFrames(pending);
    pending = rest;
    return frames.map(decodeConversationReport);
  };
  const send = (command: ConversationCommand) =>
    input.write(frame(encodeConversationCommand(command)));
  if (hello) send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 0 });
  return Object.assign(h, {
    control,
    rawReports,
    reports: () => rawReports().filter((report) => report.type !== 'hello'),
    send,
  }) as Harness;
}

/** 讓 stream 的 'data' 與 `open` 的 promise 都跑完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function bound(h: Harness, threadId = 't1'): Promise<void> {
  h.control.ready();
  h.send({ type: 'bind', threadId });
  await settle();
  expect(h.reports()).toEqual([{ type: 'ready' }, { type: 'bound', threadId }]);
}

describe('bind', () => {
  it('建起那一條再回 bound；boundThread 從送出 bind 那一刻就是它', async () => {
    let release: () => void = () => undefined;
    const h = harness(() => new Promise((resolve) => (release = resolve)));
    h.control.ready();
    h.send({ type: 'bind', threadId: 't1' });
    await settle();
    expect(h.control.boundThread).toBe('t1');
    expect(h.opened).toEqual(['t1']);
    expect(h.reports()).toEqual([{ type: 'ready' }]);
    release();
    await settle();
    expect(h.reports()).toEqual([{ type: 'bound', threadId: 't1' }]);
  });

  it('建不起來也回 bound、記一行；閒置從失敗那一刻算', async () => {
    const h = harness(async () => {
      throw new Error('日誌太大');
    });
    h.control.ready();
    h.send({ type: 'bind', threadId: 't1' });
    await settle();
    expect(h.reports()).toEqual([{ type: 'ready' }, { type: 'bound', threadId: 't1' }]);
    expect(h.warnings).toEqual([expect.stringContaining('日誌太大')]);
    h.clock += 500;
    h.control.checkIdle();
    expect(h.reports()).toEqual([{ type: 'idle', idleMs: 500 }]);
  });

  it('已綁了：同一條再回一次 bound，別條不改綁、記一行', async () => {
    const h = harness();
    await bound(h);
    h.send({ type: 'bind', threadId: 't1' });
    h.send({ type: 'bind', threadId: 't2' });
    await settle();
    expect(h.reports()).toEqual([{ type: 'bound', threadId: 't1' }]);
    expect(h.control.boundThread).toBe('t1');
    expect(h.opened).toEqual(['t1']);
    expect(h.warnings).toEqual([expect.stringContaining('不改綁 "t2"')]);
  });
});

describe('閒置回報', () => {
  it('沒綁、還在建：不回報', async () => {
    let release: () => void = () => undefined;
    const h = harness(() => new Promise((resolve) => (release = resolve)));
    h.control.ready();
    h.control.checkIdle();
    h.send({ type: 'bind', threadId: 't1' });
    await settle();
    h.control.checkIdle();
    expect(h.reports()).toEqual([{ type: 'ready' }]);
    release();
  });

  it('變成閒置送 idle（帶已經閒了多久），一直閒著不重送；不閒了送 busy', async () => {
    const h = harness();
    await bound(h);
    h.state.idle = true;
    h.state.lastActiveAt = 400;
    h.control.checkIdle();
    h.clock += 5_000;
    h.control.checkIdle();
    expect(h.reports()).toEqual([{ type: 'idle', idleMs: 600 }]);
    h.state.idle = false;
    h.control.checkIdle();
    h.control.checkIdle();
    expect(h.reports()).toEqual([{ type: 'busy' }]);
  });

  it('閒著的期間最後活動時間往前推了：再送一次 idle，從新的時間點算', async () => {
    const h = harness();
    await bound(h);
    h.state.idle = true;
    h.state.lastActiveAt = 1_000;
    h.control.checkIdle();
    h.clock = 9_000;
    h.state.lastActiveAt = 8_000;
    h.control.checkIdle();
    expect(h.reports()).toEqual([
      { type: 'idle', idleMs: 0 },
      { type: 'idle', idleMs: 1_000 },
    ]);
  });

  it('不閒時不推最後活動時間的條件：閒置從最後一次問到不閒的時間算（同 sweepIdle 的重新計時）', async () => {
    const h = harness();
    await bound(h);
    h.state.lastActiveAt = 1_000;
    h.clock = 5_000;
    h.control.checkIdle();
    h.state.idle = true;
    h.clock = 6_000;
    h.control.checkIdle();
    expect(h.reports()).toEqual([{ type: 'idle', idleMs: 1_000 }]);
  });
});

describe('drain', () => {
  it('仍閒置：停收新的一輪、回 drained', async () => {
    const h = harness();
    await bound(h);
    h.state.idle = true;
    h.send({ type: 'drain' });
    await settle();
    expect(h.reports()).toEqual([{ type: 'drained' }]);
    expect(h.stopped).toBe(1);
  });

  it('不閒了：回 busy、照收', async () => {
    const h = harness();
    await bound(h);
    h.state.idle = true;
    h.control.checkIdle();
    h.state.idle = false;
    h.send({ type: 'drain' });
    await settle();
    expect(h.reports()).toEqual([{ type: 'idle', idleMs: 1_000 }, { type: 'busy' }]);
    expect(h.stopped).toBe(0);
  });
});

describe('一輪', () => {
  it('收到 bind 起每 heartbeatMs 一次心跳，open 還沒完成也送，跨過一輪照送，close 才停', async () => {
    vi.useFakeTimers();
    let finishOpen = (): void => undefined;
    const h = harness(() => new Promise<void>((resolve) => (finishOpen = resolve)));
    h.control.ready();
    h.reports();
    h.send({ type: 'bind', threadId: 't1' });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.reports()).toEqual([{ type: 'heartbeat' }]);
    finishOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reports()).toEqual([{ type: 'bound', threadId: 't1' }]);
    h.control.turn('t1', 'begin');
    await vi.advanceTimersByTimeAsync(1_000);
    h.control.turn('t1', 'end');
    await vi.advanceTimersByTimeAsync(1_000);
    h.control.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      h.reports().filter((report) => report.type !== 'idle' && report.type !== 'busy'),
    ).toEqual([
      { type: 'turn', phase: 'begin' },
      { type: 'heartbeat' },
      { type: 'turn', phase: 'end' },
      { type: 'heartbeat' },
    ]);
  });

  it('綁定之前不送心跳', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.control.ready();
    h.reports();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.reports().filter((report) => report.type === 'heartbeat')).toEqual([]);
  });

  it('沒看到開始的結束、別條 thread 的邊緣：不送', async () => {
    const h = harness();
    await bound(h);
    h.control.turn('t1', 'end');
    h.control.turn('t2', 'begin');
    expect(h.reports()).toEqual([]);
  });
});

describe('stdin', () => {
  it('EOF 叫 onEnd 一次', async () => {
    const h = harness();
    h.input.end();
    await settle();
    expect(h.ended).toBe(1);
  });

  it('解不開的框當成 EOF、記一行，之後的框不理', async () => {
    const h = harness();
    h.control.ready();
    h.input.write(frame(Buffer.from([0x7f])));
    h.send({ type: 'bind', threadId: 't1' });
    await settle();
    expect(h.ended).toBe(1);
    expect(h.warnings).toEqual([expect.stringContaining('讀不懂')]);
    expect(h.reports()).toEqual([{ type: 'ready' }]);
  });

  it('一個框拆成兩段送到也收得齊', async () => {
    const h = harness();
    h.control.ready();
    const bytes = frame(encodeConversationCommand({ type: 'bind', threadId: '長一點的-thread' }));
    h.input.write(bytes.subarray(0, 3));
    await settle();
    h.input.write(bytes.subarray(3));
    await settle();
    expect(h.reports()).toEqual([
      { type: 'ready' },
      { type: 'bound', threadId: '長一點的-thread' },
    ]);
  });
});

describe('hello', () => {
  it('一建構就先送自己的 hello；監督行程的 hello 帶來 token，之後照常 bind', async () => {
    const h = harness(undefined, false);
    await settle();
    expect(h.rawReports()).toEqual([{ type: 'hello', version: PROTOCOL_VERSION, runsLoop: true }]);
    expect(h.control.hostToken).toBeUndefined();
    h.send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 0 });
    await settle();
    expect(h.control.hostToken).toBe(TOKEN);
    expect(h.tokens).toEqual([TOKEN]);
    await bound(h);
  });

  it.each<[string, ConversationCommand]>([
    ['不是 hello', { type: 'bind', threadId: 't1' }],
    ['版本不對', { type: 'hello', version: PROTOCOL_VERSION + 1, token: TOKEN, modelRequests: 0 }],
  ])('第一框%s：當成解不開的框，結束、記一行，之後的框不理', async (_name, first) => {
    const h = harness(undefined, false);
    h.control.ready();
    h.send(first);
    h.send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 0 });
    h.send({ type: 'bind', threadId: 't1' });
    await settle();
    expect(h.ended).toBe(1);
    expect(h.opened).toEqual([]);
    expect(h.control.hostToken).toBeUndefined();
    expect(h.tokens).toEqual([]);
    expect(h.warnings).toEqual([expect.stringContaining('第一框要是版本')]);
  });

  it('之後又來的 hello 不換 token、記一行', async () => {
    const h = harness();
    h.send({
      type: 'hello',
      version: PROTOCOL_VERSION,
      token: 'ffeeddccbbaa99887766554433221100',
      modelRequests: 0,
    });
    await settle();
    expect(h.control.hostToken).toBe(TOKEN);
    expect(h.tokens).toEqual([TOKEN]);
    expect(h.warnings).toEqual([expect.stringContaining('又送了一次 hello')]);
  });

  it('收到給組合行程的 leaf 不理：不回報、不記警告', async () => {
    const h = harness();
    h.send({ type: 'leaf', pid: 4242 });
    await settle();
    expect(h.reports()).toEqual([]);
    expect(h.warnings).toEqual([]);
  });
});

describe('bind() 與橋的 attach 共用一條路（#2769）', () => {
  it('bind() 回 ok、bound 已送出；同一條再綁一次也回 ok 並再送一次 bound', async () => {
    const h = harness();
    h.control.ready();
    expect(await h.control.bind('t1')).toEqual({ ok: true });
    expect(h.reports()).toEqual([{ type: 'ready' }, { type: 'bound', threadId: 't1' }]);
    expect(await h.control.bind('t1')).toEqual({ ok: true });
    expect(h.reports()).toEqual([{ type: 'bound', threadId: 't1' }]);
    expect(h.opened).toEqual(['t1']);
  });

  it('已綁別條就拒，回原因、記一行、不改綁', async () => {
    const h = harness();
    await h.control.bind('t1');
    h.reports();
    const outcome = await h.control.bind('t2');
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason).toContain('t1');
    expect(h.warnings).toHaveLength(1);
    expect(h.control.boundThread).toBe('t1');
    expect(h.reports()).toEqual([]);
  });

  it('attached：沒綁與 open 還在跑都是 false，open 結束（含失敗）才是 true', async () => {
    let release: () => void = () => undefined;
    const h = harness(() => new Promise((resolve) => (release = resolve)));
    expect(h.control.attached).toBe(false);
    const pending = h.control.bind('t1');
    expect(h.control.attached).toBe(false);
    release();
    await pending;
    expect(h.control.attached).toBe(true);

    const failed = harness(async () => {
      throw new Error('日誌太大');
    });
    await failed.control.bind('t1');
    expect(failed.control.attached).toBe(true);
  });

  it('isIdle 與回報給監督行程的閒置同一個口徑；沒綁不算閒；stopAdmission 轉給 handler', async () => {
    const h = harness();
    expect(h.control.isIdle()).toBe(false);
    await h.control.bind('t1');
    h.state.idle = false;
    expect(h.control.isIdle()).toBe(false);
    h.state.idle = true;
    expect(h.control.isIdle()).toBe(true);
    h.control.stopAdmission();
    expect(h.stopped).toBe(1);
  });

  it('stdio 的 bind 照舊：送 bound、起心跳（沒旗標的路徑不動）', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.control.ready();
    h.send({ type: 'bind', threadId: 't1' });
    await vi.advanceTimersByTimeAsync(1_500);
    const types = h.reports().map((report) => report.type);
    expect(types).toContain('bound');
    expect(types).toContain('heartbeat');
  });
});

describe('模型請求閘', () => {
  it('監督行程 hello 帶的上限交給閘；acquire／release 經控制面送出，granted 交回閘；EOF 關掉閘', async () => {
    const gate = new SupervisorRequestGate();
    const h = harness(undefined, false, gate);
    h.send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 3 });
    await settle();
    expect(gate.limit).toBe(3);
    h.rawReports();

    const pending = gate.acquire();
    await settle();
    expect(h.reports()).toEqual([{ type: 'acquire', request: 1 }]);
    h.send({ type: 'granted', request: 1 });
    const release = await pending;
    release();
    await settle();
    expect(h.reports()).toEqual([{ type: 'release', request: 1 }]);

    const orphaned = gate.acquire();
    await settle();
    h.input.end();
    await expect(orphaned).rejects.toThrow('監督行程正在收這個對話行程');
    expect(h.ended).toBe(1);
  });

  it('之後又來的 hello 不換上限', async () => {
    const gate = new SupervisorRequestGate();
    const h = harness(undefined, false, gate);
    h.send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 3 });
    h.send({ type: 'hello', version: PROTOCOL_VERSION, token: TOKEN, modelRequests: 9 });
    await settle();
    expect(gate.limit).toBe(3);
  });
});

describe('holdUnpersisted：沒落盤的對話行程（#4161）', () => {
  const at = 5;
  function handlerWith(
    state: { readonly idle: boolean; readonly lastActiveAt: number } | undefined,
    events: readonly unknown[] | undefined,
  ) {
    return {
      idleState: vi.fn(() => state),
      open: vi.fn(async () => undefined),
      stopAdmission: vi.fn(),
      liveSessionEvents: vi.fn(() => events as never),
    };
  }

  it('記憶體裡有內容的 thread 閒著也回不閒：監督行程不照閒置時間收、名額滿也不挑它', () => {
    const held = holdUnpersisted(handlerWith({ idle: true, lastActiveAt: at }, [{}]));
    expect(held.idleState('t')).toEqual({ idle: false, lastActiveAt: at });
  });

  it('還沒建好、建了但沒有內容、本來就不閒的：照原樣', () => {
    expect(holdUnpersisted(handlerWith(undefined, undefined)).idleState('t')).toBeUndefined();
    expect(
      holdUnpersisted(handlerWith({ idle: true, lastActiveAt: at }, [])).idleState('t'),
    ).toEqual({ idle: true, lastActiveAt: at });
    expect(
      holdUnpersisted(handlerWith({ idle: true, lastActiveAt: at }, undefined)).idleState('t'),
    ).toEqual({ idle: true, lastActiveAt: at });
    expect(
      holdUnpersisted(handlerWith({ idle: false, lastActiveAt: at }, [{}])).idleState('t'),
    ).toEqual({ idle: false, lastActiveAt: at });
  });

  it('open 與 stopAdmission 交給原 handler', async () => {
    const inner = handlerWith(undefined, undefined);
    const held = holdUnpersisted(inner);
    await held.open('t');
    held.stopAdmission();
    expect(inner.open).toHaveBeenCalledWith('t');
    expect(inner.stopAdmission).toHaveBeenCalledTimes(1);
  });
});
