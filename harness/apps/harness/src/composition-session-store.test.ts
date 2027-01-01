import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_PERSISTENCE_WINDOW_MS,
  resumeClosingInterruptedTurn,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  attachSessionPersistence,
  SessionLogOffset,
  SessionRegistry,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { PairSendError, type Json } from '@nexus/host-bridge';
import { createWireClient } from '@nexus/wire';

import {
  createCompositionSessionStore,
  createSessionLogHandles,
  createSessionLogLink,
  LOG_CALLS_IN_FLIGHT,
  LOG_CHUNK_UNITS,
  splitAtCodePoints,
  type SessionLogLink,
} from './composition-session-store.js';
import {
  handOverSessionWriter,
  openJsonlSessionStore,
  sessionPathsIn,
} from './jsonl-session-store.js';
import { spawnerFlock } from './kernel-file-lock.js';
import { createSessionLogBudget } from './session-log-budget.js';
import { failFirstUnlock, perlFlock } from './test-flock.fixture.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';
import { scriptedPatchText } from './scripted-serve.js';
import { internalThreadPath } from './wire-handler.js';
import { runServe } from './serve-run.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const ID = 'composed-thread';
let root: string;
let dir: string;
let warnings: string[];
let written: string[];

beforeEach(async () => {
  root = temps.tempDir('nexus-composed-');
  dir = join(root, 'project');
  warnings = [];
  written = [];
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

  it('分叉出來的新會話另帶來源的會話目錄名；沒有 isSeeded 或沒有來源的不帶', async () => {
    const parent = 'parent';
    const cases = [
      [
        { isSeeded: true, parentSession: parent },
        basename(sessionPathsIn(dir, parent).sessionDirectory),
      ],
      [{ parentSession: parent }, undefined],
      [{ isSeeded: true }, undefined],
    ] as const;
    for (const [lineage, expected] of cases) {
      const { link, calls } = fakeLink();
      const stored = createCompositionSessionStore(local(), link).create({
        ...header(),
        ...lineage,
      });
      await stored.flush();
      expect(calls[0]?.payload['sourceDirectory']).toBe(expected);
      await stored.close();
    }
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

  it('空的一批什麼都不做；關掉之後 append、flush 拒絕', async () => {
    const { link, calls } = fakeLink();
    const stored = createCompositionSessionStore(local(), link).create(header());

    await stored.append([]);
    await stored.close();

    expect(calls).toEqual([]);
    await expect(stored.append([event(0)])).rejects.toBeInstanceOf(SessionHandleClosedError);
    await expect(stored.flush()).rejects.toBeInstanceOf(SessionHandleClosedError);
  });

  it('log_open 失敗可以重試，交接只做一次；沒回把手就拒絕', async () => {
    const answers: (Json | Error)[] = [new Error('橋忙'), {}, { log: 3 }];
    const { link, methods } = fakeLink((call) =>
      call.method === 'log_open' ? (answers.shift() ?? null) : null,
    );
    const stored = createCompositionSessionStore(local(), link).create(header());

    await expect(stored.append([event(0)])).rejects.toThrow('橋忙');
    await expect(stored.append([event(0)])).rejects.toThrow('沒有回寫入把手');
    await stored.append([event(0)]);

    expect(methods()).toEqual(['log_open', 'log_open', 'log_open', 'log_append']);
  });

  it('租約被佔的錯照 TS 後端的型別拋', async () => {
    const { link } = fakeLink((call) =>
      call.method === 'log_flush' ? new Error('locked: 別人握著') : null,
    );
    const stored = createCompositionSessionStore(local(), link).create(header());

    await expect(stored.flush()).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
  });

  it('回覆帶的大小超過額度時講一行；沒超過或沒帶不講', async () => {
    const answers: Json[] = [null, { bytes: 10 }, { bytes: 11 }];
    const { link } = fakeLink((call) =>
      call.method === 'log_flush' ? (answers.shift() ?? null) : null,
    );
    const budget = createSessionLogBudget(10);
    const stored = createCompositionSessionStore(
      openJsonlSessionStore({
        directory: dir,
        warn: (message) => warnings.push(message),
        logBudget: budget,
      }),
      link,
    ).create(header());
    await stored.flush();
    await stored.flush();
    expect(warnings).toEqual([]);
    await stored.flush();

    expect(warnings.join('\n')).toContain('比現在的額度');
  });

  it('log_close 失敗：close 拒絕，這一側照樣收掉', async () => {
    const { link } = fakeLink((call) => (call.method === 'log_close' ? new Error('關不掉') : null));
    const store = createCompositionSessionStore(local(), link);
    const stored = store.create(header());
    await stored.flush();

    await expect(stored.close()).rejects.toThrow('關不掉');

    expect(() => store.create(header())).not.toThrow();
  });

  it('交出寫入的把手不能再寫、寫過的不能交；不是 JSONL 的把手拒絕', async () => {
    const handed = local().create(header());
    await handOverSessionWriter(handed);
    await expect(handed.append([event(0)])).rejects.toThrow('交出去');
    await handed.close();

    const wrote = local().create(header());
    await wrote.append([event(0)]);
    await expect(handOverSessionWriter(wrote)).rejects.toThrow('不能交出去');
    await wrote.close();

    expect(() => handOverSessionWriter({} as never)).toThrow(TypeError);
  });

  it('照會話 id 找把手：先把還沒送的送上橋、不等落盤；交不過去回 null，沒有的與關掉的回 undefined（#4764）', async () => {
    let refuse = false;
    const { link, methods } = fakeLink(({ method }) =>
      refuse && method !== 'log_open' ? new Error('寫不進去') : null,
    );
    const handles = createSessionLogHandles();
    const sessions = new SessionRegistry(ID);
    const persistence = attachSessionPersistence(
      sessions,
      createCompositionSessionStore(local(), link, handles),
      { windowMs: MAX_PERSISTENCE_WINDOW_MS, warn: (message) => warnings.push(message) },
    );
    expect(await handles.of('別份')).toBeUndefined();
    // 這一份還沒寫過東西，沒有把手。
    expect(await handles.of(ID)).toBeUndefined();
    sessions.root.append('tool/call', { callId: 'c1', name: 'x', arguments: '{}' });
    expect(methods()).toEqual([]);
    expect(await handles.of(ID)).toBe(7);
    expect(methods()).toEqual(['log_open', 'log_append']);

    refuse = true;
    sessions.root.append('tool/call', { callId: 'c2', name: 'x', arguments: '{}' });
    await handles.of(ID);
    sessions.root.append('tool/call', { callId: 'c3', name: 'x', arguments: '{}' });
    expect(await handles.of(ID)).toBeNull();
    expect(methods().filter((method) => method === 'log_flush')).toHaveLength(1);
    expect(warnings.join()).toContain('會話日誌寫入被拒');

    refuse = false;
    expect(await handles.of(ID)).toBe(7);
    await persistence.dispose();
    expect(await handles.of(ID)).toBeUndefined();
  });

  it('同一個會話 id 重新打開後，舊的那一份才關掉：找到的還是新的', async () => {
    const handles = createSessionLogHandles();
    const forgetOld = handles.add(ID, () => Promise.resolve(1));
    handles.add(ID, () => Promise.resolve(2));
    forgetOld();
    expect(await handles.of(ID)).toBe(2);
  });

  it('splitAtCodePoints 不超過上限、不拆代理對', () => {
    expect(splitAtCodePoints('ab𠮷cd', 3)).toEqual(['ab', '𠮷c', 'd']);
    expect(splitAtCodePoints('abc', 3)).toEqual(['abc']);
  });
});

describe('交出時放鎖失敗之後的重送', () => {
  async function resumedAfterFailedHandOver() {
    const seed = local().create(header());
    await seed.append([event(0)]);
    await seed.close();
    const names = await readdir(dir, { recursive: true });
    const log = join(dir, names.find((name) => name.endsWith('.jsonl')) as string);
    await appendFile(log, '{"torn');

    const { link, calls } = fakeLink();
    const store = createCompositionSessionStore(
      openJsonlSessionStore({ directory: dir, lock: failFirstUnlock(perlFlock(spawnerFlock)) }),
      link,
    );
    const mine = await store.resume(ID);
    const sessions = new SessionRegistry(ID, { rootSeed: mine.events });
    const persistence = attachSessionPersistence(sessions, store, {
      resumedRoot: { stored: mine.stored, storedCount: SessionLogOffset(mine.events.length) },
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
      warn: (message) => warnings.push(message),
    });
    sessions.root.append('turn/start', { kind: 'message', text: 'p' } as never);
    await expect(persistence.flush()).rejects.toThrow('flush 失敗');
    return { log, calls, persistence };
  }

  it('沒人插寫：下一次 flush 交接成功，留著的那一批送得出去', async () => {
    const { calls, persistence } = await resumedAfterFailedHandOver();
    await persistence.flush();
    expect(calls.map((call) => call.method)).toEqual(['log_open', 'log_append', 'log_flush']);
    await persistence.dispose();
  });

  it('別人接手寫過：重送不再動檔案，帶的是原本的顆數', async () => {
    const { log, calls, persistence } = await resumedAfterFailedHandOver();
    const other = await local().resume(ID);
    await other.stored.append([event(1), event(2)]);
    await other.stored.close();
    const before = await readFile(log, 'utf8');

    await persistence.flush();
    expect(await readFile(log, 'utf8')).toBe(before);
    expect(calls[0]).toMatchObject({ method: 'log_open', payload: { events: 1 } });
    await persistence.dispose();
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

  it('paused 的拒絕與有呼叫在飛時的 busy 也重送；別的錯是回覆，不是沒送出去', async () => {
    const { fake, sent, answers } = client();
    const refusals: (Error | undefined)[] = [];
    const call = fake.call;
    fake.call = (method: string) => {
      const refusal = refusals.shift();
      return refusal === undefined ? call(method) : Promise.reject<Json>(refusal);
    };
    const link = createSessionLogLink();
    link.connect(fake);
    await link.send('a', null);

    refusals.push(new PairSendError('paused', '暫停'));
    const second = link.send('b', null);
    await settle();
    expect(sent).toEqual(['a']);
    answers[0]?.();
    await second;
    expect(sent).toEqual(['a', 'b']);

    refusals.push(new Error('組合行程回錯'));
    const { reply } = await link.send('c', null);
    await expect(reply).rejects.toThrow('組合行程回錯');
  });

  it('連線沒了就不再等暫停解除，直接叫 call', async () => {
    const { fake, sent } = client();
    fake.paused = true;
    fake.closed = Promise.resolve();
    const link = createSessionLogLink();
    link.connect(fake);
    await settle();

    await link.send('a', null);

    expect(sent).toEqual(['a']);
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

function bufferedSocketFetch(socketPath: string): typeof globalThis.fetch {
  return async (input, init) => {
    const sent = new Request(input, init);
    const body = await sent.text();
    const { pathname, search } = new URL(sent.url);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath,
          path: `${pathname}${search}`,
          method: sent.method,
          headers: Object.fromEntries(sent.headers),
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () => {
            const received = chunks.length === 0 ? null : Buffer.concat(chunks);
            resolve(new Response(received, { status: incoming.statusCode ?? 500 }));
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };
}

describe('serve 的接線', () => {
  const WINDOW_LONGER_THAN_THE_WAIT_MS = 600_000;
  async function openThread(sessionLog: boolean): Promise<readonly string[]> {
    const home = join(root, 'home');
    await mkdir(home, { mode: 0o700 });
    const patch = join(root, 'p.yml');
    await writeFile(
      patch,
      scriptedPatchText(
        [{ content: '好' }],
        `- id: session-persistence\n  config:\n    windowMs: ${WINDOW_LONGER_THAN_THE_WAIT_MS}\n`,
      ),
    );
    const sockets = await mkdtemp(join(tmpdir(), 'ncs-'));
    const fake = fakeLink();
    const running = await runServe({
      argv: ['--session-log', join(root, 'logs'), '--patch', patch],
      cwd: root,
      log: () => undefined,
      env: { [HARNESS_HOME_ENV]: home },
      conversation: {
        socketPath: join(sockets, 'c.sock'),
        auth: { authenticate: () => OWNER_PRINCIPAL },
        boundThread: () => 'wired',
        onTurn: () => undefined,
        ...(sessionLog && { sessionLog: fake.link }),
      },
    });
    try {
      await running?.conversationHandler?.open('wired');
      const started = await createWireClient({
        baseUrl: 'http://localhost',
        fetch: bufferedSocketFetch(join(sockets, 'c.sock')),
      }).runStart('wired', '嗨');
      expect(started.type).toBe('success');
      if (sessionLog) {
        await vi.waitFor(() => {
          expect(fake.calls.map((call) => String(call.payload.lines)).join('')).toContain(
            '"turn/end"',
          );
        }, 10_000);
        await vi.waitFor(() => {
          expect(running?.conversationHandler?.idleState('wired')?.idle).toBe(true);
        }, 10_000);
        const flushes = () => fake.methods().filter((method) => method === 'log_flush').length;
        const before = flushes();
        const drained = await bufferedSocketFetch(join(sockets, 'c.sock'))(
          `http://localhost${internalThreadPath('wired', 'flush')}`,
          { method: 'POST' },
        );
        expect(drained.ok).toBe(true);
        expect(flushes()).toBe(before + 1);
      }
      return fake.methods();
    } finally {
      await running?.close();
      await rm(sockets, { recursive: true, force: true });
    }
  }

  it('給了 sessionLog：寫入走它，不等清單上的批次窗口；前台的排空請求走到 log_flush', async () => {
    const methods = await openThread(true);
    expect(methods.slice(0, 2)).toEqual(['log_open', 'log_append']);
  }, 60_000);

  it('落盤那一列寫壞了（只在記憶體裡）：一輪講完之後交給控制面的 thread 一直不閒，監督行程不收它；落盤正常的照常變閒（#4161）', async () => {
    async function idleAfterTurn(persistenceRow: string): Promise<boolean | undefined> {
      const home = await mkdtemp(join(root, 'home-'));
      const patch = join(home, 'p.yml');
      await writeFile(patch, scriptedPatchText([{ content: '好' }], persistenceRow));
      const sockets = await mkdtemp(join(tmpdir(), 'ncs-'));
      let ended = false;
      const running = await runServe({
        argv: ['--patch', patch],
        cwd: root,
        log: () => undefined,
        env: { [HARNESS_HOME_ENV]: home },
        conversation: {
          socketPath: join(sockets, 'c.sock'),
          auth: { authenticate: () => OWNER_PRINCIPAL },
          boundThread: () => 'wired',
          onTurn: (_threadId, phase) => {
            if (phase === 'end') ended = true;
          },
        },
      });
      try {
        await running?.conversationHandler?.open('wired');
        const started = await createWireClient({
          baseUrl: 'http://localhost',
          fetch: bufferedSocketFetch(join(sockets, 'c.sock')),
        }).runStart('wired', '嗨');
        expect(started.type).toBe('success');
        await vi.waitFor(() => {
          expect(ended).toBe(true);
        }, 10_000);
        await vi
          .waitFor(() => {
            expect(running?.conversationHandler?.idleState('wired')?.idle).toBe(true);
          }, 3_000)
          .catch(() => undefined);
        return running?.conversationHandler?.idleState('wired')?.idle;
      } finally {
        await running?.close();
        await rm(sockets, { recursive: true, force: true });
      }
    }
    expect(
      await idleAfterTurn(
        `- id: session-persistence\n  config:\n    windowMs: ${String(MAX_PERSISTENCE_WINDOW_MS + 1)}\n`,
      ),
    ).toBe(false);
    expect(await idleAfterTurn('- id: session-persistence\n  config:\n    windowMs: 50\n')).toBe(
      true,
    );
  }, 60_000);

  it('沒給：自己寫檔', async () => {
    expect(await openThread(false)).toEqual([]);
    const logs = await readdir(join(root, 'logs'), { recursive: true });
    expect(logs.some((name) => name.endsWith('.jsonl'))).toBe(true);
  }, 60_000);
});
