/**
 * 前台問對話行程而連線斷掉時：等監督行程的 `down`，不把連線斷當成行程沒了；刪除搬檔前再確認寫租約放了。
 * 對話行程換成 Unix socket 上的假 HTTP 伺服器、監督行程換成記憶體裡的控制通道、寫租約的鎖換成假的，`SupervisorClient`、轉送器、刪除與落盤是真的。
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { SESSION_LOG_FORMAT_VERSION, SessionAlreadyOwnedError } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FrontForwarder } from './front-forward.js';
import { threadAccessOverSocket, threadActivityOverSocket } from './front-wire.js';
import { openJsonlSessionStore, sessionPathsIn } from './jsonl-session-store.js';
import type { TryLock } from './session-lease.js';
import { SupervisorClient, SupervisorGoneError } from './supervisor-client.js';
import {
  encodeFrontEvent,
  frame,
  PROTOCOL_VERSION,
  type FrontEvent,
} from './supervisor-protocol.js';
import {
  readThreadDeletionState,
  THREAD_DELETIONS_FILE,
  ThreadDeletions,
} from './thread-deletion.js';
import { ThreadOrganization } from './thread-organization.js';
import { internalThreadPath } from './wire-handler.js';
import { WRITER_EXIT_TIMEOUT_MS, WriterExitLimit } from './writer-exit-limit.js';

const ID = 'a';
const CHILD = 'a/run-1';
const PROJECT = 'p';
const EVICTED = { type: 'down', threadId: ID, cause: 'evicted' } as const;

const cleanups: (() => Promise<void> | void)[] = [];
let dir: string;
let projectDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'front-exit-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  projectDir = join(dir, 'sessions', PROJECT);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

const hangUp: Answer = (request) => void request.socket.destroy();
const ignore: Answer = () => {};
const succeed: Answer = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    request.url?.endsWith('/access') === true ? '{"access":null}' : '{"activity":["run"]}',
  );
};

/** 前台，`a` 的對話行程已經 `up`。第 n 個請求由 `answers[n]` 答，超過的由最後一個答；`emit` 一次給幾顆，就在同一批送到。 */
async function front(...answers: readonly Answer[]) {
  const socket = join(dir, 'c.sock');
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const answer = answers[Math.min(seen.length, answers.length - 1)]!;
    seen.push(request.url ?? '');
    answer(request, response);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const input = new PassThrough();
  let written = 0;
  const output = new PassThrough().on('data', () => (written += 1));
  const supervisor = new SupervisorClient({ input, output });
  const emit = (...events: readonly FrontEvent[]): void =>
    void input.write(Buffer.concat(events.map((event) => frame(encodeFrontEvent(event)))));
  const up: FrontEvent = { type: 'up', threadId: ID, socket };
  emit({ type: 'hello', version: PROTOCOL_VERSION, token: '00112233445566778899aabbccddeeff' }, up);
  await vi.waitFor(() => expect(supervisor.socketOf(ID)).toBe(socket));
  const forwarder = new FrontForwarder();
  cleanups.push(async () => {
    forwarder.close();
    input.end();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    supervisor,
    forwarder,
    seen,
    emit,
    up,
    /** 前台送給監督行程的框數。 */
    sent: () => written,
    disconnect: () => void input.end(),
  };
}

/** 到現在還沒有結果。 */
async function stillPending(work: Promise<unknown>): Promise<void> {
  const pending = Symbol('pending');
  const later = new Promise((resolve) => setTimeout(() => resolve(pending), 150));
  expect(await Promise.race([work, later])).toBe(pending);
}

const settled = (work: Promise<unknown>) =>
  work.then(
    () => ({ ok: true }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );

async function seed(id: string, parentSession?: string): Promise<void> {
  const stored = openJsonlSessionStore({ directory: projectDir }).create({
    version: SESSION_LOG_FORMAT_VERSION,
    id,
    createdAt: 1,
    cwd: '/work/p',
    ...(parentSession !== undefined && { parentSession }),
  });
  await stored.append([{ type: 'model/usage', seq: 0, time: 1, data: {} } as SessionEvent]);
  await stored.close();
}

/** 假的鎖：第 n 次試拿時 `isHeld(n)` 是 `true` 就當別人握著。 */
function leases(isHeld: (attempt: number) => boolean) {
  const state = { tries: 0, released: 0 };
  const lock: TryLock = async () => {
    state.tries += 1;
    if (isHeld(state.tries)) throw Object.assign(new Error('held'), { code: 'EWOULDBLOCK' });
    return async () => {
      state.released += 1;
    };
  };
  return { state, lock };
}

function deletionsOver(f: Awaited<ReturnType<typeof front>>, lock: TryLock, writerExitMs?: number) {
  const port = threadActivityOverSocket(f.supervisor, f.forwarder);
  const deletions = new ThreadDeletions({
    home: dir,
    sessionsRoot: join(dir, 'sessions'),
    deletedRoot: join(dir, 'deleted'),
    graceMs: 1_000,
    now: () => 1,
    releaseWriter: (id, limit) => port.release!(id, limit),
    lock,
    ...(writerExitMs !== undefined && { writerExitMs }),
  });
  return () =>
    deletions.delete({ threadId: ID, projectKey: PROJECT, actor: { kind: 'owner' } as const });
}

const inPlace = (id = ID): boolean => existsSync(sessionPathsIn(projectDir, id).log);
const moved = (id = ID): boolean =>
  existsSync(sessionPathsIn(join(dir, 'deleted', PROJECT), id).log);

async function expectUntouched(): Promise<void> {
  expect([inPlace(), moved()]).toEqual([true, false]);
  expect((await readThreadDeletionState(join(dir, THREAD_DELETIONS_FILE))).intent).toBeNull();
}

describe('連線斷了，行程正在收', () => {
  it('down 晚到：刪除等到它才搬，搬完成功', async () => {
    await seed(ID);
    const f = await front(hangUp);
    const deleting = deletionsOver(f, leases(() => false).lock)();
    await stillPending(deleting);
    expect(inPlace()).toBe(true);
    f.emit(EVICTED);
    await deleting;
    expect([inPlace(), moved()]).toEqual([false, true]);
    expect(f.seen).toEqual([internalThreadPath(ID, 'release')]);
  });

  it.each([false, true])(
    'down 晚到：封存（stopActivity: %s）等到它，成功',
    async (stopActivity) => {
      const f = await front(hangUp);
      const port = threadActivityOverSocket(f.supervisor, f.forwarder);
      const organization = await ThreadOrganization.open(dir);
      const warnings: string[] = [];
      const archiving = organization.archive(ID, {
        stopActivity,
        known: async () => true,
        activity: () => port.activity(ID),
        stop: () => port.stop(ID),
        warn: (message) => void warnings.push(message),
      });
      await stillPending(archiving);
      f.emit(EVICTED);
      await archiving;
      expect(organization.archivedThreadIds).toEqual([ID]);
      expect(warnings).toEqual([]);
      expect(f.seen).toEqual([internalThreadPath(ID, stopActivity ? 'stop' : 'activity')]);
    },
  );

  it('down 晚到：問擁有者的也等到它，當成沒有行程', async () => {
    const f = await front(hangUp);
    const asking = threadAccessOverSocket(f.supervisor, f.forwarder)(ID);
    await stillPending(asking);
    f.emit(EVICTED);
    expect(await asking).toBeUndefined();
  });

  it('down 在連線斷之前就到：不用再等', async () => {
    const f = await front((request) => {
      f.emit(EVICTED);
      setTimeout(() => request.socket.destroy(), 50);
    });
    await threadActivityOverSocket(f.supervisor, f.forwarder).release!(ID, new WriterExitLimit());
  });

  it('down 與新行程的 up 同一批到、路徑相同：對新行程再問一次，回它的答案', async () => {
    const f = await front(hangUp, succeed);
    const asking = threadActivityOverSocket(f.supervisor, f.forwarder).activity(ID);
    await stillPending(asking);
    f.emit(EVICTED, f.up);
    expect(await asking).toEqual(['run']);
    expect(f.seen).toHaveLength(2);
  });

  it('新行程不回：還是原本那個時限，到了就失敗', async () => {
    const f = await front(hangUp, ignore);
    const asking = settled(threadActivityOverSocket(f.supervisor, f.forwarder, 500).stop(ID));
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    f.emit(EVICTED, f.up);
    await vi.waitFor(() => expect(f.seen).toHaveLength(2));
    expect((await asking).ok).toBe(false);
  });
});

describe('連線斷了，沒有等到行程收完', () => {
  it('別條的 down 不算；到時限刪除失敗，對話還在、意圖撤掉', async () => {
    await seed(ID);
    const f = await front(hangUp);
    const lease = leases(() => false);
    const deleting = settled(deletionsOver(f, lease.lock, 400)());
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    f.emit({ ...EVICTED, threadId: 'b' });
    expect((await deleting).ok).toBe(false);
    expect(lease.state.tries).toBe(0);
    await expectUntouched();
  });

  it('封存不帶 stopActivity：到時限失敗，沒有封存', async () => {
    const f = await front(hangUp);
    const port = threadActivityOverSocket(f.supervisor, f.forwarder, 200);
    const organization = await ThreadOrganization.open(dir);
    const archiving = organization.archive(ID, {
      known: async () => true,
      activity: () => port.activity(ID),
      stop: () => port.stop(ID),
    });
    expect((await settled(archiving)).ok).toBe(false);
    expect(organization.archivedThreadIds).toEqual([]);
  });

  it('等的時候控制通道斷了：不等到時限就失敗，不搬檔', async () => {
    await seed(ID);
    const f = await front(hangUp);
    const deleting = settled(deletionsOver(f, leases(() => false).lock, 60_000)());
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    f.disconnect();
    expect((await deleting).ok).toBe(false);
    await expectUntouched();
  });
});

describe('要了行程、還沒 up', () => {
  /** `a` 沒有行程，另一個請求剛要了一個、監督行程還沒回答。 */
  async function loading(...answers: readonly Answer[]) {
    const f = await front(...answers);
    f.emit(EVICTED);
    await vi.waitFor(() => expect(f.supervisor.socketOf(ID)).toBeUndefined());
    const opening = settled(f.supervisor.ensure(ID, 'read-only'));
    await new Promise((resolve) => setImmediate(resolve));
    return { ...f, opening };
  }

  it('刪除等它起來、請它放手才搬，不另外要行程', async () => {
    await seed(ID);
    const f = await loading(succeed);
    const sent = f.sent();
    const deleting = deletionsOver(f, leases(() => false).lock)();
    await stillPending(deleting);
    expect([inPlace(), moved()]).toEqual([true, false]);
    f.emit(f.up);
    await deleting;
    expect(f.seen).toEqual([internalThreadPath(ID, 'release')]);
    expect(moved()).toBe(true);
    expect(f.sent()).toBe(sent);
  });

  it('沒起來：照沒有行程，刪得掉', async () => {
    await seed(ID);
    const f = await loading(succeed);
    const deleting = deletionsOver(f, leases(() => false).lock)();
    f.emit({ ...EVICTED, cause: 'crash' });
    await deleting;
    expect(f.seen).toEqual([]);
    expect(moved()).toBe(true);
  });

  it('一直沒起來：到時限失敗，不搬檔', async () => {
    await seed(ID);
    const f = await loading(succeed);
    expect((await settled(deletionsOver(f, leases(() => false).lock, 200)())).ok).toBe(false);
    await expectUntouched();
  });

  it('封存問的照沒有行程，不等', async () => {
    const f = await loading(succeed);
    expect(await threadActivityOverSocket(f.supervisor, f.forwarder).activity(ID)).toEqual([]);
  });
});

describe('控制通道', () => {
  it('先斷、連線後斷：不當成行程沒了，刪除失敗', async () => {
    await seed(ID);
    const f = await front((request) => {
      f.disconnect();
      setTimeout(() => request.socket.destroy(), 50);
    });
    expect((await settled(deletionsOver(f, leases(() => false).lock)())).ok).toBe(false);
    await expectUntouched();
  });

  it('問之前就斷了：行程表是空的也不當成沒有行程', async () => {
    const f = await front();
    f.disconnect();
    await vi.waitFor(() => expect(f.supervisor.socketOf(ID)).toBeUndefined());
    await expect(threadActivityOverSocket(f.supervisor, f.forwarder).activity(ID)).rejects.toThrow(
      SupervisorGoneError,
    );
  });
});

describe('時限與收尾', () => {
  it('預設 12 秒，比監督行程收一個行程的 9 秒長', () => {
    expect(WRITER_EXIT_TIMEOUT_MS).toBe(12_000);
  });

  it('連得上、只是答得久：不算進時限', async () => {
    const f = await front((request, response) => {
      setTimeout(() => succeed(request, response), 400);
    });
    const port = threadActivityOverSocket(f.supervisor, f.forwarder, 100);
    expect(await port.activity(ID)).toEqual(['run']);
  });

  it('問到答案之後不再等 down', async () => {
    const f = await front(succeed);
    const nextDown = vi.spyOn(f.supervisor, 'nextDown');
    await threadActivityOverSocket(f.supervisor, f.forwarder).activity(ID);
    expect(nextDown.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true]);
  });

  it.each([false, true])(
    '一條封存（stopActivity: %s）在等的時候，別條照樣釘選與封存',
    async (stopActivity) => {
      const f = await front(hangUp);
      const port = threadActivityOverSocket(f.supervisor, f.forwarder);
      const organization = await ThreadOrganization.open(dir);
      const known = async () => true;
      const archiving = organization.archive(ID, {
        known,
        stopActivity,
        activity: () => port.activity(ID),
        stop: () => port.stop(ID),
      });
      await vi.waitFor(() => expect(f.seen).toHaveLength(1));
      await organization.pin('b', known);
      await organization.archive('c', { known, activity: () => [], stop: () => {} });
      await stillPending(archiving);
      f.emit({ ...EVICTED, cause: 'crash' });
      await archiving;
      expect(organization.pinnedThreadIds).toEqual(['b']);
      expect([...organization.archivedThreadIds].sort()).toEqual([ID, 'c']);
    },
  );
});

describe('down 到了，寫租約還被握著', () => {
  it('對話行程答了放手、租約一直不放：到時限失敗，不搬檔', async () => {
    await seed(ID);
    const f = await front(succeed);
    const deleting = settled(deletionsOver(f, leases(() => true).lock, 200)());
    expect(await deleting).toMatchObject({ error: expect.any(SessionAlreadyOwnedError) });
    await expectUntouched();
  });

  it('不搬檔；放掉之後才搬', async () => {
    await seed(ID);
    const f = await front(hangUp);
    let held = true;
    const lease = leases(() => held);
    const deleting = deletionsOver(f, lease.lock)();
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    f.emit(EVICTED);
    await vi.waitFor(() => expect(lease.state.tries).toBeGreaterThan(1));
    await stillPending(deleting);
    expect([inPlace(), moved()]).toEqual([true, false]);
    held = false;
    await deleting;
    expect([inPlace(), moved()]).toEqual([false, true]);
    // 試拿到的那一把有放掉。
    expect(lease.state.released).toBe(1);
  });

  it('對話行程還在載入：up 晚到，到了再請它放手，放了就搬', async () => {
    await seed(ID);
    let held = true;
    const f = await front((_request, response) => {
      held = false;
      response.writeHead(204).end();
    });
    f.emit(EVICTED);
    await vi.waitFor(() => expect(f.supervisor.socketOf(ID)).toBeUndefined());
    const deleting = deletionsOver(f, leases(() => held).lock)();
    await stillPending(deleting);
    expect(f.seen).toEqual([]);
    f.emit(f.up);
    await deleting;
    expect([inPlace(), moved()]).toEqual([false, true]);
  });

  it('子代理那份還被握著：整條都不搬，放掉之後一起搬', async () => {
    await seed(ID);
    await seed(CHILD, ID);
    const f = await front(hangUp, succeed);
    let childHeld = true;
    const lease = leases((attempt) => attempt > 1 && childHeld);
    const deleting = deletionsOver(f, lease.lock)();
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    f.emit(EVICTED, f.up);
    await vi.waitFor(() => expect(lease.state.tries).toBeGreaterThan(2));
    expect([inPlace(), inPlace(CHILD), moved()]).toEqual([true, true, false]);
    childHeld = false;
    await deleting;
    expect([moved(), moved(CHILD)]).toEqual([true, true]);
    // 重試前請放手的是主對話的行程：子代理沒有自己的行程。
    expect(f.seen.length).toBeGreaterThan(2);
    expect(new Set(f.seen)).toEqual(new Set([internalThreadPath(ID, 'release')]));
  });

  it('等租約的時候主對話又長出子代理：一起搬', async () => {
    await seed(ID);
    const f = await front(hangUp);
    let held = true;
    const lease = leases(() => held);
    const deleting = deletionsOver(f, lease.lock)();
    f.emit(EVICTED);
    await vi.waitFor(() => expect(lease.state.tries).toBeGreaterThan(0));
    await seed(CHILD, ID);
    held = false;
    await deleting;
    expect([inPlace(CHILD), moved(CHILD)]).toEqual([false, true]);
  });

  it('一直不放：跟等 down 共用一個時限，到了失敗、不搬檔', async () => {
    await seed(ID);
    const f = await front(hangUp);
    const began = Date.now();
    const deleting = settled(deletionsOver(f, leases(() => true).lock, 1_000)());
    setTimeout(() => f.emit(EVICTED), 700);
    expect(await deleting).toMatchObject({ error: expect.any(SessionAlreadyOwnedError) });
    // 各算各的要 1.7 秒以上。
    expect(Date.now() - began).toBeLessThan(1_600);
    await expectUntouched();
  });

  it('對話行程答了放手、租約晚一點才放：也等', async () => {
    await seed(ID);
    const f = await front(succeed);
    const lease = leases((attempt) => attempt < 3);
    await deletionsOver(f, lease.lock)();
    expect([lease.state.tries, moved()]).toEqual([3, true]);
  });

  it('拿鎖出別的錯：不重試，失敗、不搬檔', async () => {
    await seed(ID);
    const f = await front(succeed);
    const broken = Object.assign(new Error('io'), { code: 'EIO' });
    let tries = 0;
    const deleting = deletionsOver(f, async () => {
      tries += 1;
      throw broken;
    })();
    expect(await settled(deleting)).toEqual({ ok: false, error: broken });
    expect(tries).toBe(1);
    await expectUntouched();
  });

  it('這個平台沒有鎖：只靠 down，照樣搬', async () => {
    await seed(ID);
    const f = await front(hangUp);
    const deleting = deletionsOver(f, () =>
      Promise.reject(Object.assign(new Error('none'), { code: 'ERR_FLOCK_UNAVAILABLE' })),
    )();
    await stillPending(deleting);
    f.emit(EVICTED);
    await deleting;
    expect(moved()).toBe(true);
  });

  it('只剩舊路徑的檔、沒有會話目錄：不拿鎖，照樣搬', async () => {
    await mkdir(projectDir, { recursive: true });
    await seed(ID);
    await rm(sessionPathsIn(projectDir, ID).sessionDirectory, { recursive: true });
    const f = await front(succeed);
    const lease = leases(() => true);
    await deletionsOver(f, lease.lock, 200)();
    expect(lease.state.tries).toBe(0);
  });
});
