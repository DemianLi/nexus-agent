/**
 * 組合模式會話日誌的葉子這一側（`composition-session-store.ts`）。組合行程換成只記呼叫、照劇本回覆的假橋；
 * 讀與續接用真的 JSONL 後端與臨時目錄。真的組合行程在 `per-thread.integration.test.ts`。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  resumeClosingInterruptedTurn,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { PairSendError, type Json } from '@nexus/host-bridge';

import {
  createCompositionSessionStore,
  createSessionLogLink,
  LOG_CALLS_IN_FLIGHT,
  LOG_CHUNK_UNITS,
  splitAtCodePoints,
  type SessionLogLink,
} from './composition-session-store.js';
import { openJsonlSessionStore, sessionPathsIn } from './jsonl-session-store.js';

const ID = 'composed-thread';
let root: string;
let dir: string;
let warnings: string[];
let written: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-composed-'));
  dir = join(root, 'project');
  warnings = [];
  written = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function header(): StoredSessionHeader {
  return { version: SESSION_LOG_FORMAT_VERSION, id: ID, createdAt: 1, cwd: '/tmp' };
}

function event(seq: number, type = 'model/usage', data: unknown = {}): SessionEvent {
  return { type, seq, time: 1, data } as unknown as SessionEvent;
}

function line(of: SessionEvent): string {
  return `${JSON.stringify(of)}\n`;
}

function local() {
  return openJsonlSessionStore({
    directory: dir,
    warn: (message) => warnings.push(message),
    onWritten: (id) => written.push(id),
  });
}

interface Call {
  readonly method: string;
  readonly payload: Readonly<Record<string, Json>>;
}

/** 記下呼叫的假橋；`answer` 回 `Error` 就讓那一次呼叫拒絕。 */
function fakeLink(answer: (call: Call) => Json | Error = () => null) {
  const calls: Call[] = [];
  const link: SessionLogLink = {
    async send(method, payload) {
      const call = { method, payload: payload as Call['payload'] };
      calls.push(call);
      const scripted = answer(call);
      const value = scripted === null && method === 'log_open' ? { log: 7 } : scripted;
      const reply = value instanceof Error ? Promise.reject(value) : Promise.resolve(value as Json);
      reply.catch(() => undefined);
      return { reply };
    },
  };
  const methods = () => calls.map((call) => call.method);
  return { link, calls, methods };
}

/** 手寫一份世代檔：header 行、`body`，加上舊路徑的墓碑。 */
async function plant(body: string): Promise<string> {
  const paths = sessionPathsIn(dir, ID);
  const first = `${JSON.stringify({ type: 'session', ...header() })}\n`;
  await mkdir(paths.sessionDirectory, { recursive: true });
  await writeFile(paths.log, first + body);
  await writeFile(paths.tombstone, first);
  return first;
}

describe('寫入交給組合行程', () => {
  it('新會話第一次寫才交接：log_open 帶 header 行與落點，這一側不建任何檔', async () => {
    const { link, calls, methods } = fakeLink();
    const stored = createCompositionSessionStore(local(), link).create(header());
    expect(calls).toEqual([]);

    await stored.append([event(0), event(1)]);
    await stored.flush();
    await stored.close();

    const paths = sessionPathsIn(dir, ID);
    expect(methods()).toEqual(['log_open', 'log_append', 'log_flush', 'log_close']);
    expect(calls[0]?.payload).toEqual({
      root,
      id: ID,
      project: 'project',
      directory: basename(paths.sessionDirectory),
      log: basename(paths.log),
      tombstone: basename(paths.tombstone),
      header: `${JSON.stringify({ type: 'session', ...header() })}\n`,
    });
    expect(calls[1]?.payload).toEqual({ log: 7, lines: line(event(0)) + line(event(1)) });
    await expect(readFile(paths.log)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(written).toContain(ID);
  });

  it('續接要補收尾：顆數是補之前磁碟上的，撕裂的尾巴由這一側截，寫租約放掉', async () => {
    const stored = [event(0, 'turn/start'), event(1)];
    const first = await plant(`${stored.map(line).join('')}{撕裂`);
    const { link, calls } = fakeLink();

    const resumed = await resumeClosingInterruptedTurn(
      createCompositionSessionStore(local(), link),
      ID,
    );

    expect(calls[0]?.payload).toMatchObject({ events: 2 });
    expect(calls[0]?.payload).not.toHaveProperty('header');
    expect(resumed.events.length).toBeGreaterThan(2);
    expect(calls[1]?.payload.lines).toBe(resumed.events.slice(2).map(line).join(''));
    expect(await readFile(sessionPathsIn(dir, ID).log, 'utf8')).toBe(
      first + stored.map(line).join(''),
    );
    expect(warnings.join('\n')).toContain('已截到');
    // 另一個後端拿得到寫租約。
    const again = await local().resume(ID);
    await again.stored.close();
    await resumed.stored.close();
  });

  it('續接了但沒寫：不叫組合行程，盤上不動，關掉放租約', async () => {
    const first = await plant(`${line(event(0))}{撕裂`);
    const { link, calls } = fakeLink();

    const resumed = await createCompositionSessionStore(local(), link).resume(ID);
    await resumed.stored.close();

    expect(calls).toEqual([]);
    expect(await readFile(sessionPathsIn(dir, ID).log, 'utf8')).toBe(
      `${first}${line(event(0))}{撕裂`,
    );
    const again = await local().resume(ID);
    await again.stored.close();
  });

  it('seq 不接續就拒絕，什麼都不送', async () => {
    const { link, calls } = fakeLink();
    const stored = createCompositionSessionStore(local(), link).create(header());

    await expect(stored.append([event(1)])).rejects.toThrow('不連續');

    expect(calls).toEqual([]);
  });

  it('組合行程說已經有這份：拋 SessionAlreadyExistsError', async () => {
    const { link } = fakeLink((call) =>
      call.method === 'log_flush' ? new Error('already_exists: 在了') : null,
    );
    const stored = createCompositionSessionStore(local(), link).create(header());

    await stored.append([event(0)]);

    await expect(stored.flush()).rejects.toBeInstanceOf(SessionAlreadyExistsError);
  });

  it('落盤失敗：下一批先 log_flush 重試，重試不成就拒收；成了才送新的', async () => {
    let broken = true;
    const { link, calls, methods } = fakeLink((call) =>
      broken && call.method !== 'log_open' ? new Error('磁碟滿了') : null,
    );
    const stored = createCompositionSessionStore(local(), link).create(header());

    await stored.append([event(0)]);
    await expect(stored.append([event(1)])).rejects.toThrow('磁碟滿了');
    await expect(stored.flush()).rejects.toThrow('磁碟滿了');
    expect(methods()).toEqual(['log_open', 'log_append', 'log_flush', 'log_flush']);

    broken = false;
    await stored.append([event(1)]);

    expect(methods().slice(4)).toEqual(['log_flush', 'log_append']);
    expect(calls.at(-1)?.payload.lines).toBe(line(event(1)));
  });

  it('放不進一框的行切段送，段在碼點邊界上，接回去一模一樣', async () => {
    const { link, calls } = fakeLink();
    const stored = createCompositionSessionStore(local(), link).create(header());
    const big = event(0, 'model/usage', { text: '𠮷'.repeat(LOG_CHUNK_UNITS) });

    await stored.append([big]);

    const appends = calls.filter((call) => call.method === 'log_append');
    expect(appends.length).toBeGreaterThan(1);
    expect(appends.map((call) => call.payload.more)).toEqual([
      ...appends.slice(1).map(() => true),
      undefined,
    ]);
    const pieces = appends.map((call) => call.payload.lines as string);
    expect(pieces.join('')).toBe(line(big));
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(LOG_CHUNK_UNITS);
      expect(piece).not.toMatch(/\p{Surrogate}/u);
    }
  });

  it('splitAtCodePoints 不超過上限、不拆代理對', () => {
    expect(splitAtCodePoints('ab𠮷cd', 3)).toEqual(['ab', '𠮷c', 'd']);
    expect(splitAtCodePoints('abc', 3)).toEqual(['abc']);
  });
});

describe('createSessionLogLink', () => {
  function client() {
    const sent: string[] = [];
    const answers: (() => void)[] = [];
    let drained: () => void = () => undefined;
    const fake = {
      paused: false,
      closed: new Promise<void>(() => undefined),
      writable: () =>
        new Promise<void>((resolve) => {
          drained = () => {
            fake.paused = false;
            resolve();
          };
        }),
      call: (method: string) => {
        sent.push(method);
        return new Promise<Json>((resolve) => answers.push(() => resolve(null)));
      },
    };
    return { fake, sent, answers, drain: () => drained() };
  }

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('連上之前等著；暫停時等 writable', async () => {
    const { fake, sent, drain } = client();
    const link = createSessionLogLink();
    const first = link.send('a', null);
    await settle();
    expect(sent).toEqual([]);

    fake.paused = true;
    link.connect(fake);
    await settle();
    expect(sent).toEqual([]);

    drain();
    await first;
    expect(sent).toEqual(['a']);
  });

  it('沒送出去：busy 等一下重送，斷線就讓 send 拒絕', async () => {
    const { fake, sent } = client();
    const refusals = [
      new PairSendError('busy', '滿了'),
      undefined,
      new PairSendError('not_connected', '斷了'),
    ];
    const call = fake.call;
    fake.call = (method: string) => {
      const refusal = refusals.shift();
      if (refusal === undefined) return call(method);
      const rejected = Promise.reject<Json>(refusal);
      return rejected;
    };
    const link = createSessionLogLink();
    link.connect(fake);

    await link.send('a', null);
    expect(sent).toEqual(['a']);
    await expect(link.send('b', null)).rejects.toThrow('斷了');
  });

  it('中間一段沒送出去：append 拒絕，同一批重送從頭來', async () => {
    let sends = 0;
    const calls: string[] = [];
    const link: SessionLogLink = {
      async send(method) {
        if (method === 'log_append' && (sends += 1) === 2) throw new Error('橋斷了');
        calls.push(method);
        return { reply: Promise.resolve(method === 'log_open' ? { log: 1 } : null) };
      },
    };
    const stored = createCompositionSessionStore(local(), link).create(header());
    const big = event(0, 'model/usage', { text: 'x'.repeat(LOG_CHUNK_UNITS * 2) });

    await expect(stored.append([big])).rejects.toThrow('橋斷了');
    // seq 沒前進：同一顆還能再送。
    await stored.append([big]);
  });

  it(`同時最多 ${String(LOG_CALLS_IN_FLIGHT)} 個在飛，回了一個才送下一個`, async () => {
    const { fake, sent, answers } = client();
    const link = createSessionLogLink();
    link.connect(fake);
    for (let index = 0; index < LOG_CALLS_IN_FLIGHT; index += 1) await link.send('a', null);
    const extra = link.send('b', null);
    await settle();
    expect(sent).toHaveLength(LOG_CALLS_IN_FLIGHT);

    answers[0]?.();
    await extra;

    expect(sent.at(-1)).toBe('b');
  });
});
