/**
 * 監督行程控制面的編解碼。向量檔與 Rust 端 `supervisor_protocol.rs` 的測試共用：兩邊各自對它編、解，格式一邊改了另一邊就紅。
 * 四組都雙向測，不只測這一側上線用到的方向：對話行程與前台各只用其中兩支，另外兩支沒人測就會跟 Rust 漂開。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  DEATH_CAUSES,
  FRONT_EXIT_START,
  PROTOCOL_VERSION,
  SupervisorProtocolError,
  type ConversationCommand,
  type ConversationReport,
  type FrontEvent,
  type FrontRequest,
  decodeConversationCommand,
  decodeConversationReport,
  decodeFrontEvent,
  decodeFrontRequest,
  encodeConversationCommand,
  encodeConversationReport,
  encodeFrontEvent,
  encodeFrontRequest,
  decodeHostReport,
  encodeHostCommand,
} from './supervisor-protocol.js';
import type { HostCommand, HostReport } from './supervisor-protocol.js';

interface Vector<T> {
  readonly value: T;
  readonly hex: string;
}

const VECTORS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../../../native/sandbox-spawner/supervisor-vectors.json', import.meta.url),
    ),
    'utf8',
  ),
) as {
  protocolVersion: number;
  frontExitStart: number;
  conversationCommands: Vector<ConversationCommand>[];
  conversationReports: Vector<ConversationReport>[];
  frontRequests: Vector<FrontRequest>[];
  frontEvents: Vector<FrontEvent>[];
  hostCommands: Vector<HostCommand>[];
  hostReports: Vector<HostReport>[];
};

interface Codec<T extends { readonly type: string }> {
  readonly vectors: readonly Vector<T>[];
  readonly encode: (value: T) => Buffer;
  readonly decode: (payload: Buffer) => T;
  /** 這一組所有的 `type`。型別是從訊息的 union 推的：新增一則訊息沒加進來就編不過，加進來沒寫向量，下面那條就紅。 */
  readonly types: Readonly<Record<T['type'], true>>;
}

type AnyCodec = Codec<{ readonly type: string }>;

const codec = <T extends { readonly type: string }>(c: Codec<T>): AnyCodec =>
  c as unknown as AnyCodec;

const CODECS: Record<string, AnyCodec> = {
  conversationCommands: codec<ConversationCommand>({
    vectors: VECTORS.conversationCommands,
    encode: encodeConversationCommand,
    decode: decodeConversationCommand,
    types: {
      hello: true,
      bind: true,
      drain: true,
      leaf: true,
      approve: true,
      granted: true,
      'timed-out': true,
    },
  }),
  conversationReports: codec<ConversationReport>({
    vectors: VECTORS.conversationReports,
    encode: encodeConversationReport,
    decode: decodeConversationReport,
    types: {
      hello: true,
      ready: true,
      bound: true,
      turn: true,
      idle: true,
      busy: true,
      heartbeat: true,
      drained: true,
      approved: true,
      acquire: true,
      release: true,
      cancel: true,
    },
  }),
  frontRequests: codec<FrontRequest>({
    vectors: VECTORS.frontRequests,
    encode: encodeFrontRequest,
    decode: decodeFrontRequest,
    types: {
      hello: true,
      ensure: true,
      release: true,
      ready: true,
      'admission-stopped': true,
      approve: true,
    },
  }),
  frontEvents: codec<FrontEvent>({
    vectors: VECTORS.frontEvents,
    encode: encodeFrontEvent,
    decode: decodeFrontEvent,
    types: {
      hello: true,
      'stop-admission': true,
      up: true,
      down: true,
      capacity: true,
      stats: true,
      approved: true,
    },
  }),
};

const cases = Object.entries(CODECS).flatMap(([group, c]) =>
  c.vectors.map((v, at) => [`${group}[${String(at)}]`, c, v] as const),
);

describe('supervisor-protocol', () => {
  it('協定版本跟向量檔（也就是 Rust 那一側）相同', () => {
    expect(PROTOCOL_VERSION).toBe(VECTORS.protocolVersion);
  });

  it('前台起動失敗的結束碼跟向量檔（也就是 Rust 那一側）相同', () => {
    expect(FRONT_EXIT_START).toBe(VECTORS.frontExitStart);
  });

  it.each(cases)('%s 照向量檔編碼', (_, c, { value, hex }) => {
    expect(c.encode(value).toString('hex')).toBe(hex);
  });

  it.each(cases)('%s 從向量檔解回同一則', (_, c, { value, hex }) => {
    expect(c.decode(Buffer.from(hex, 'hex'))).toEqual(value);
  });

  it('每一組的每一種訊息都有向量，每一類死因也有', () => {
    for (const c of Object.values(CODECS)) {
      expect(new Set(c.vectors.map((v) => v.value.type))).toEqual(new Set(Object.keys(c.types)));
    }
    const downs = VECTORS.frontEvents.flatMap(({ value, hex }) =>
      value.type === 'down' ? [{ cause: value.cause, code: Buffer.from(hex, 'hex').at(-1) }] : [],
    );
    expect(downs).toEqual(DEATH_CAUSES.map((cause, at) => ({ cause, code: at + 1 })));
  });

  it('送錯方向的框：每一組的每一則，其他三支解碼器都丟協定錯誤', () => {
    for (const [group, c] of Object.entries(CODECS)) {
      for (const { hex } of c.vectors) {
        for (const [other, d] of Object.entries(CODECS)) {
          if (other === group) continue;
          expect(() => d.decode(Buffer.from(hex, 'hex')), `${group} → ${other}`).toThrow(
            SupervisorProtocolError,
          );
        }
      }
    }
  });

  it('編碼器不夾值：數字欄位超出 u32 的範圍就丟 RangeError，不繞回', () => {
    for (const idleMs of [-1, 2 ** 32]) {
      expect(() => encodeConversationReport({ type: 'idle', idleMs })).toThrow(RangeError);
    }
  });

  it('截斷、多出來、不認得的種類與列舉碼都丟協定錯誤', () => {
    for (const c of Object.values(CODECS)) {
      for (const { hex } of c.vectors) {
        const bytes = Buffer.from(hex, 'hex');
        for (let cut = 0; cut < bytes.length; cut++) {
          expect(() => c.decode(bytes.subarray(0, cut))).toThrow(SupervisorProtocolError);
        }
        expect(() => c.decode(Buffer.concat([bytes, Buffer.from([0])]))).toThrow(
          SupervisorProtocolError,
        );
      }
      expect(() => c.decode(Buffer.from('Z'))).toThrow('不認得的種類');
    }
    const turn = encodeConversationReport({ type: 'turn', phase: 'end' });
    turn[1] = 2;
    expect(() => decodeConversationReport(turn)).toThrow('不認得的一輪階段');
    const hello = encodeConversationReport({ type: 'hello', version: 4, runsLoop: true });
    hello[hello.length - 1] = 2;
    expect(() => decodeConversationReport(hello)).toThrow('不認得的 loop 宣告');
    const ensure = encodeFrontRequest({
      type: 'ensure',
      threadId: '',
      open: 'run',
      sharedRoot: false,
    });
    ensure[ensure.length - 2] = 2;
    expect(() => decodeFrontRequest(ensure)).toThrow('不認得的打開方式');
    ensure[ensure.length - 2] = 0;
    ensure[ensure.length - 1] = 2;
    expect(() => decodeFrontRequest(ensure)).toThrow('不認得的可寫根種類');
    for (const code of [0, DEATH_CAUSES.length + 1, 255]) {
      const down = encodeFrontEvent({ type: 'down', threadId: '', cause: 'heap' });
      down[down.length - 1] = code;
      expect(() => decodeFrontEvent(down)).toThrow('不認得的死因');
      const approved = encodeFrontEvent({
        type: 'approved',
        request: 1,
        receipt: { kind: 'approval' },
      });
      approved[5] = 3;
      expect(() => decodeFrontEvent(approved)).toThrow('不認得的核准回條');
    }
  });

  it('「結果不明」：不認得的回答、選擇與結果，組合行程回 none，都丟協定錯誤', () => {
    const approve = encodeConversationCommand({
      type: 'approve',
      request: 1,
      interruptId: '',
      answer: { kind: 'approval' },
    });
    const answer = (...tail: number[]) =>
      decodeConversationCommand(Buffer.concat([approve.subarray(0, -1), Buffer.from(tail)]));
    expect(() => answer(2)).toThrow('不認得的回答');
    const one = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
    const seq = [5, 0, 0, 0, 0, 0, 0, 0];
    expect(answer(...one, ...seq, 2)).toMatchObject({
      answer: { question: '', answers: [{ log: '', seq: 5, choice: 'redo' }] },
    });
    for (const choice of [0, 4]) {
      expect(() => answer(...one, ...seq, choice)).toThrow('不認得的選擇');
    }
    expect(() => answer(...one, 0, 0, 0, 0, 0, 0, 0x20, 0, 1)).toThrow('安全範圍');

    const stale = encodeFrontEvent({
      type: 'approved',
      request: 1,
      receipt: { kind: 'unknown-outcome', question: 'q', result: { type: 'stale' } },
    });
    stale[stale.length - 1] = 4;
    expect(() => decodeFrontEvent(stale)).toThrow('不認得的回答結果');
    const report = encodeConversationReport({
      type: 'approved',
      request: 1,
      receipt: { kind: 'approval' },
    });
    report[report.length - 1] = 0;
    expect(() => decodeConversationReport(report)).toThrow('不能是 none');
  });

  it('seq 不是 0 以上的安全整數：編碼丟 RangeError', () => {
    for (const seq of [-1, 1.5, 2 ** 53, Number.NaN]) {
      expect(() =>
        encodeFrontRequest({
          type: 'approve',
          request: 1,
          threadId: 't',
          interruptId: 'i',
          answer: {
            kind: 'unknown-outcome',
            question: 'q',
            answers: [{ log: 'l', seq, choice: 'done' }],
          },
        }),
      ).toThrow(RangeError);
    }
  });
});

describe('supervisor-protocol 宿主控制通道', () => {
  it.each(VECTORS.hostCommands.map((v, at) => [`hostCommands[${String(at)}]`, v] as const))(
    '%s 照向量檔編碼',
    (_, { value, hex }) => {
      expect(encodeHostCommand(value).toString('hex')).toBe(hex);
    },
  );

  it.each(VECTORS.hostReports.map((v, at) => [`hostReports[${String(at)}]`, v] as const))(
    '%s 從向量檔解回同一則',
    (_, { value, hex }) => {
      expect(decodeHostReport(Buffer.from(hex, 'hex'))).toEqual(value);
    },
  );

  it('每一種回報都有向量；截斷、多出來、不認得的種類都丟協定錯誤', () => {
    expect(new Set(VECTORS.hostReports.map((v) => v.value.type))).toEqual(
      new Set(['hello', 'ready', 'violation', 'unregistered', 'config-broken', 'denied']),
    );
    for (const { hex } of VECTORS.hostReports) {
      const bytes = Buffer.from(hex, 'hex');
      for (let cut = 0; cut < bytes.length; cut++) {
        expect(() => decodeHostReport(bytes.subarray(0, cut))).toThrow(SupervisorProtocolError);
      }
      expect(() => decodeHostReport(Buffer.concat([bytes, Buffer.from([0])]))).toThrow(
        SupervisorProtocolError,
      );
    }
    expect(() => decodeHostReport(Buffer.from('Z'))).toThrow('不認得的種類');
  });
});
