import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FrontPluginFailures,
  PluginFailureOutbox,
  wireFrontPluginFailures,
  type PluginFailureFrame,
} from './front-plugin-failures.js';
import { FrontForwarder } from './front-forward.js';
import { RowGaps } from './row-gaps.js';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ROW = {
  id: 'row-a',
  module: '@nexus/plugin-a',
  stage: 'module',
  message: '載不進來',
} as const;

async function conversation(
  threadId: string,
  options: { waitMs?: number; maxPending?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'front-plugin-failures-'));
  const socket = join(dir, 'c.sock');
  const warnings: string[] = [];
  const outbox = new PluginFailureOutbox({
    warn: (line) => warnings.push(line),
    ...(options.waitMs !== undefined && { waitMs: options.waitMs }),
    ...(options.maxPending !== undefined && { maxPending: options.maxPending }),
  });
  const state = { connects: 0, acks: 0, failAcks: 0 };
  const path = `/internal/threads/${threadId}/plugin-failures`;
  const server = createServer((request, response) => {
    if (request.url === path && request.method === 'GET') {
      state.connects += 1;
      const answer = outbox.stream();
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      const body = Readable.fromWeb(answer.body as never);
      request.once('close', () => body.destroy());
      body.pipe(response);
      return;
    }
    if (request.url === path && request.method === 'POST') {
      let text = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => (text += chunk));
      request.on('end', () => {
        state.acks += 1;
        if (state.failAcks > 0) {
          state.failAcks -= 1;
          response.writeHead(500).end();
          return;
        }
        response.writeHead(outbox.ackBody(JSON.parse(text)) ? 204 : 400).end();
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socket, outbox, state, warnings };
}

function front(handle: (threadId: string, frame: PluginFailureFrame) => Promise<void>) {
  const forwarder = new FrontForwarder();
  const subject = new FrontPluginFailures({ forwarder });
  const downs: [string, string][] = [];
  subject.downWith((threadId, cause) => downs.push([threadId, cause]));
  subject.handleWith(handle);
  cleanups.push(() => {
    subject.close();
    forwarder.close();
  });
  return { subject, downs };
}

describe('PluginFailureOutbox＋FrontPluginFailures', () => {
  it('前台接上之前發現的留著，接上時整份送、前台處理完回條，留著的清掉', async () => {
    const upstream = await conversation('t1');
    upstream.outbox.note([{ ...ROW, newlyDropped: true }], 'startup');
    upstream.outbox.noteSelfDisabled({ id: 'row-b', module: '@nexus/plugin-b' });
    const seen: PluginFailureFrame[] = [];
    const { subject } = front((_threadId, frame) => {
      seen.push(frame);
      return Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(2);
    expect(seen.map((frame) => [frame.kind, 'row' in frame && frame.row.id, frame.seq])).toEqual([
      ['failed', 'row-a', 1],
      ['self-disabled', 'row-b', 2],
    ]);
    expect(seen[0]).toMatchObject({ at: 'startup', row: { stage: 'module', newlyDropped: true } });
    await upstream.outbox.flush();
    upstream.outbox.noteSelfDisabled({ id: 'row-c', module: '@nexus/plugin-c' });
    await expect.poll(() => upstream.state.acks).toBe(3);
    expect(seen.map((frame) => frame.seq)).toEqual([1, 2, 3]);
  });

  it('前台處理拋了：不回條，斷線重連後對話行程重送；處理成功才回條', async () => {
    const upstream = await conversation('t1');
    upstream.outbox.note([ROW], 'thread-assembly');
    let calls = 0;
    const { subject } = front(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('寫不進去')) : Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks, { timeout: 5000 }).toBe(1);
    expect(calls).toBe(2);
    expect(upstream.state.connects).toBe(2);
  });

  it('回條掉了（前台處理完、回條送不到）：重送時前台不再處理一次，只補回條', async () => {
    const upstream = await conversation('t1');
    upstream.state.failAcks = 1;
    upstream.outbox.noteSelfDisabled({ id: 'row-b', module: '@nexus/plugin-b' });
    let calls = 0;
    const { subject } = front(() => {
      calls += 1;
      return Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks, { timeout: 5000 }).toBe(2);
    expect(calls).toBe(1);
    await upstream.outbox.flush();
  });

  it('flush：前台接著時等回條，回條到了就回；逾時只記一行日誌、不 reject，留著的之後補送', async () => {
    const upstream = await conversation('t1', { waitMs: 150 });
    let release: (() => void) | undefined;
    const { subject } = front(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    subject.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.connects).toBe(1);
    upstream.outbox.note([ROW], 'thread-assembly');
    const started = Date.now();
    await upstream.outbox.flush();
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(upstream.warnings).toHaveLength(1);
    expect(upstream.warnings[0]).not.toContain('載不進來');
    await upstream.outbox.flush();
    expect(upstream.warnings).toHaveLength(1);
    release?.();
    await expect.poll(() => upstream.state.acks).toBe(1);
  });

  it('flush：前台沒接著就不等（綁定時那次組裝發生在送 bound 之前）', async () => {
    const upstream = await conversation('t1', { waitMs: 5000 });
    upstream.outbox.note([ROW], 'thread-assembly');
    const started = Date.now();
    await upstream.outbox.flush();
    expect(Date.now() - started).toBeLessThan(500);
    expect(upstream.warnings).toEqual([]);
    const seen: number[] = [];
    const { subject } = front((_threadId, frame) => {
      seen.push(frame.seq);
      return Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    await expect.poll(() => seen).toEqual([1]);
  });

  it('留著的超過上限就丟最舊的、只講一次', async () => {
    const upstream = await conversation('t1', { maxPending: 2 });
    for (const id of ['a', 'b', 'c', 'd']) {
      upstream.outbox.noteSelfDisabled({ id, module: `m-${id}` });
    }
    expect(upstream.warnings).toHaveLength(1);
    const seen: string[] = [];
    const { subject } = front((_threadId, frame) => {
      if ('row' in frame) seen.push(frame.row.id);
      return Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    await expect.poll(() => seen).toEqual(['c', 'd']);
  });

  it('別的行程的回條不理；讀不懂的回 400', async () => {
    const upstream = await conversation('t1');
    upstream.outbox.noteSelfDisabled({ id: 'a', module: 'm' });
    expect(upstream.outbox.ack('別的行程', 1)).toBe(false);
    expect(upstream.outbox.ackBody({ boot: upstream.outbox.boot })).toBe(false);
    expect(upstream.outbox.ackBody('x')).toBe(false);
    const started = Date.now();
    const { subject } = front(() => new Promise<void>(() => {}));
    subject.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.connects).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(upstream.outbox.ack(upstream.outbox.boot, 1)).toBe(true);
  });

  it('down 時通知補記那一支，帶死因', async () => {
    const upstream = await conversation('t1');
    const { subject, downs } = front(() => Promise.resolve());
    subject.up('t1', upstream.socket);
    subject.down('t1', 'crash');
    expect(downs).toEqual([['t1', 'crash']]);
  });
});

describe('wireFrontPluginFailures（前台認列、去重、補記）', () => {
  function wired(known: Record<string, string>, whileHandling?: () => Promise<void>) {
    const forwarder = new FrontForwarder();
    const link = new FrontPluginFailures({ forwarder });
    cleanups.push(() => {
      link.close();
      forwarder.close();
    });
    const noted: unknown[] = [];
    const warnings: string[] = [];
    const gaps = new RowGaps();
    let rereads = 0;
    wireFrontPluginFailures(
      link,
      {
        knownRows: () => Promise.resolve(new Map(Object.entries(known))),
        read: () => {
          rereads += 1;
          return Promise.reject(new Error('必掛的列掉了'));
        },
        noteResults: (results) => {
          noted.push(['results', results.acceptedSeq, results.rows]);
          return Promise.resolve(whileHandling?.());
        },
        noteLostProcess: () => {
          noted.push(['lost']);
          return Promise.resolve();
        },
      },
      {
        note: (rows, at) => noted.push(['failed', rows, at]),
        noteSelfDisabled: (row) => noted.push(['self-disabled', row]),
        flush: () => Promise.resolve(),
      },
      (line) => warnings.push(line),
      gaps,
    );
    return { link, gaps, noted, warnings, rereads: () => rereads };
  }

  it('不在前台清單上的列丟掉、同一個 id 只講一次；記進去的模組名取前台那份', async () => {
    const upstream = await conversation('t1');
    upstream.outbox.note([ROW], 'startup');
    upstream.outbox.note([{ ...ROW, id: 'ghost', module: 'evil' }], 'startup');
    upstream.outbox.note([{ ...ROW, id: 'ghost', module: 'evil' }], 'reread');
    upstream.outbox.noteSelfDisabled({ id: 'row-b', module: '偽造的名字' });
    const { link, noted, warnings } = wired({
      'row-a': '@nexus/plugin-a',
      'row-b': '@nexus/plugin-b',
    });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(4);
    expect(noted).toEqual([
      ['failed', [{ ...ROW, module: '@nexus/plugin-a' }], 'startup'],
      ['self-disabled', { id: 'row-b', module: '@nexus/plugin-b' }],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ghost');
  });

  it('failed 記進去的模組名取前台那份，不取對話行程送來的', async () => {
    const upstream = await conversation('t1');
    upstream.outbox.note([{ ...ROW, module: '偽造的模組名' }], 'reread');
    const { link, noted } = wired({ 'row-a': '@nexus/plugin-a' });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
    expect(noted).toEqual([['failed', [{ ...ROW, module: '@nexus/plugin-a' }], 'reread']]);
  });

  it('self-disabled 同一個行程同一列只記一筆', async () => {
    const upstream = await conversation('t1');
    for (let i = 0; i < 3; i += 1) {
      upstream.outbox.noteSelfDisabled({ id: 'row-b', module: '@nexus/plugin-b' });
    }
    const { link, noted } = wired({ 'row-b': '@nexus/plugin-b' });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(3);
    expect(noted).toHaveLength(1);
  });

  const MOUNTED = { id: 'row-a', digest: 'd', kind: 'mounted', tree: 1, thread: 2 } as const;
  const DROPPED = {
    id: 'row-b',
    digest: 'e',
    kind: 'dropped',
    step: 'tree',
    stage: 'apply',
    at: 3,
  } as const;

  it('組裝結果：原樣交給清單的讀取器，不在清單上的列不另外講，處理完才回條', async () => {
    const { link, noted, warnings } = wired({});
    const upstream = await conversation('t1');
    upstream.outbox.noteResults({ acceptedSeq: 7, rows: [MOUNTED, DROPPED] });
    upstream.outbox.noteResults({ acceptedSeq: null, rows: [{ ...DROPPED, step: 'thread' }] });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(2);
    expect(noted).toEqual([
      ['results', 7, [MOUNTED, DROPPED]],
      ['results', null, [{ ...DROPPED, step: 'thread' }]],
    ]);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['列不是物件', { rows: [null] }],
    ['rows 不是陣列', { rows: 'row-a' }],
    [
      '列太多（對話行程沒截）',
      { rows: Object.assign(Array(513).fill(MOUNTED), { slice: () => Array(513).fill(MOUNTED) }) },
    ],
    ['acceptedSeq 不是數字', { acceptedSeq: '7' }],
    ['沒有 id', { rows: [{ ...MOUNTED, id: '' }] }],
    ['摘要太長', { rows: [{ ...MOUNTED, digest: 'x'.repeat(65) }] }],
    ['kind 不認得', { rows: [{ ...MOUNTED, kind: 'absent' }] }],
    ['kind 不認得，其餘像掉了', { rows: [{ ...DROPPED, kind: 'absent' }] }],
    ['tree 不是整數', { rows: [{ ...MOUNTED, tree: 1.5 }] }],
    ['thread 是負的', { rows: [{ ...MOUNTED, thread: -1 }] }],
    ['step 不認得', { rows: [{ ...DROPPED, step: 'later' }] }],
    ['stage 不認得', { rows: [{ ...DROPPED, stage: 'later' }] }],
    ['at 不是數字', { rows: [{ ...DROPPED, at: null }] }],
  ])('組裝結果看不懂（%s）：不收、不回條，後面的照收', async (_, bad) => {
    const { link, noted } = wired({});
    const upstream = await conversation('t1');
    upstream.outbox.noteResults({ acceptedSeq: 7, rows: [MOUNTED], ...bad } as never);
    upstream.outbox.noteResults({ acceptedSeq: 8, rows: [MOUNTED] });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
    expect(noted).toEqual([['results', 8, [MOUNTED]]]);
  });

  it('組裝結果：讀取器還沒處理完就不回條', async () => {
    let release = (): void => {};
    const { link, noted } = wired({}, () => new Promise((resolve) => (release = resolve)));
    const upstream = await conversation('t1');
    upstream.outbox.noteResults({ acceptedSeq: 1, rows: [MOUNTED] });
    link.up('t1', upstream.socket);
    await expect.poll(() => noted.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstream.state.acks).toBe(0);
    release();
    await expect.poll(() => upstream.state.acks).toBe(1);
  });

  it('沒回報過結果就死掉的行程才算沒開成；正常收掉的、回報過的不算', async () => {
    const { link, noted } = wired({});
    link.down('t1', 'crash');
    link.down('t2', 'crash');
    expect(noted).toEqual([['lost'], ['lost']]);
    link.down('t1', 'evicted');
    link.down('t1', 'shutdown');
    const upstream = await conversation('t3');
    upstream.outbox.noteResults({ acceptedSeq: 1, rows: [MOUNTED] });
    link.up('t3', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
    link.down('t3', 'crash');
    expect(noted.filter((entry) => (entry as unknown[])[0] === 'lost')).toHaveLength(2);
  });

  it('組裝結果：超過一筆收得下的列數就截掉；一個行程講到上限就不再處理，換了行程重新算', async () => {
    const { link, noted } = wired({});
    const many = await conversation('t1', { maxPending: 400 });
    many.outbox.noteResults({ acceptedSeq: 1, rows: Array.from({ length: 600 }, () => MOUNTED) });
    for (let i = 0; i < 259; i += 1) many.outbox.noteResults({ acceptedSeq: 1, rows: [MOUNTED] });
    link.up('t1', many.socket);
    await expect.poll(() => many.state.acks, { timeout: 10_000 }).toBe(260);
    expect(noted).toHaveLength(256);
    expect((noted[0] as unknown[])[2]).toHaveLength(512);
    link.down('t1', 'evicted');
    const next = await conversation('t1');
    next.outbox.noteResults({ acceptedSeq: 1, rows: [MOUNTED] });
    link.up('t1', next.socket);
    await expect.poll(() => next.state.acks).toBe(1);
    expect(noted).toHaveLength(257);
  }, 20_000);

  const CUT = {
    id: 'row-b',
    module: '@nexus/plugin-b',
    service: 'notes',
    cycle: ['row-b', 'row-a'],
  } as const;
  const KNOWN = { 'row-a': '@nexus/plugin-a', 'row-b': '@nexus/plugin-b' };

  it('選配依賴沒接上：指名列、服務與圈上的列；別條對話再報同一條不重講，不進變更紀錄', async () => {
    const { link, noted, warnings } = wired(KNOWN);
    for (const thread of ['t1', 't2', 't3']) {
      const upstream = await conversation(thread);
      upstream.outbox.noteCut(CUT);
      link.up(thread, upstream.socket);
      await expect.poll(() => upstream.state.acks).toBe(1);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/row-b[^]*notes[^]*row-b → row-a → row-b/u);
    const other = await conversation('t4');
    other.outbox.noteCut({ ...CUT, service: 'clock' });
    link.up('t4', other.socket);
    await expect.poll(() => other.state.acks).toBe(1);
    expect(warnings).toHaveLength(2);
    other.outbox.noteCut({ ...CUT, cycle: ['row-b', 'row-c', 'row-a'] });
    await expect.poll(() => other.state.acks).toBe(2);
    expect(warnings[2]).toContain('row-b → row-c → row-a → row-b');
    expect(noted).toEqual([]);
  });

  it('沒接上的回報：列不在前台清單上的不印那一條；控制字元換掉，日誌不會多出一行；講到上限就停', async () => {
    const { link, warnings } = wired(KNOWN);
    const upstream = await conversation('t1', { maxPending: 400 });
    upstream.outbox.noteCut({ ...CUT, id: 'ghost' });
    upstream.outbox.noteCut({ ...CUT, service: '假的\n[清單] 另一行' });
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(2);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('不在清單上的列 "ghost"');
    expect(warnings[1]).not.toContain('\n');
    for (let i = 0; i < 300; i += 1) upstream.outbox.noteCut({ ...CUT, service: `s${String(i)}` });
    await expect.poll(() => upstream.state.acks, { timeout: 10_000 }).toBe(302);
    expect(warnings).toHaveLength(1 + 256);
  });

  it.each([
    ['service 是空的', { service: '' }],
    ['cycle 不是陣列', { cycle: 'row-a' as never }],
    ['cycle 裡不是字串', { cycle: [1] as never }],
    ['cycle 裡是空字串', { cycle: [''] }],
    ['cycle 裡的 id 太長', { cycle: ['x'.repeat(513)] }],
    ['service 太長', { service: 'x'.repeat(513) }],
    ['cycle 太長', { cycle: Array.from({ length: 513 }, () => 'row-a') }],
  ])('沒接上的回報看不懂（%s）：不印、不回條，後面的照收', async (_, bad) => {
    const { link, warnings } = wired(KNOWN);
    const upstream = await conversation('t1');
    upstream.outbox.noteCut({ ...CUT, ...bad });
    upstream.outbox.noteCut(CUT);
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
    expect(warnings).toHaveLength(1);
  });

  /** 一條新對話：一個行程，讀一次清單，回報這幾列。 */
  async function report(
    link: FrontPluginFailures,
    thread: string,
    gaps: Parameters<PluginFailureOutbox['noteGaps']>[0],
  ): Promise<void> {
    const upstream = await conversation(thread);
    upstream.outbox.noteGaps(gaps);
    link.up(thread, upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
  }

  it('缺服務的列：指名列與每一個服務，連開三條只講一次；好了之後又缺再講；不進變更紀錄', async () => {
    const { link, noted, warnings } = wired(KNOWN);
    const lacking = [
      { id: 'row-a', services: [] },
      { id: 'row-b', services: ['x.svc', 'y.svc'] },
    ];
    for (const thread of ['t1', 't2', 't3']) await report(link, thread, lacking);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/row-a[^]*內核不收/u);
    expect(warnings[1]).toMatch(/row-b[^]*x\.svc、y\.svc/u);
    await report(link, 't4', []);
    expect(warnings).toHaveLength(2);
    await report(link, 't5', [{ id: 'row-b', services: ['y.svc'] }]);
    expect(warnings).toHaveLength(3);
    expect(noted).toEqual([]);
  });

  it('缺服務的列：前台自己重讀講過的不再講，多缺一個服務才講', async () => {
    const { link, gaps, warnings } = wired(KNOWN);
    expect(gaps.claim('row-b', ['x.svc'])).toEqual(['x.svc']);
    await report(link, 't1', [{ id: 'row-b', services: ['x.svc'] }]);
    expect(warnings).toEqual([]);
    expect(gaps.claim('row-b', ['x.svc'])).toEqual([]);
    await report(link, 't2', [{ id: 'row-b', services: ['x.svc', 'y.svc'] }]);
    expect(warnings).toHaveLength(1);
  });

  it('缺服務的列：同一個行程第一次一定送，之後跟上次一樣就不再送', async () => {
    const upstream = await conversation('t1');
    const sent: number[] = [];
    const { subject } = front((_threadId, frame) => {
      if (frame.kind === 'gaps') sent.push(frame.rows.length);
      return Promise.resolve();
    });
    subject.up('t1', upstream.socket);
    for (const rows of [[], [], [{ id: 'row-b', services: ['x.svc'] }], []]) {
      upstream.outbox.noteGaps(rows);
    }
    await expect.poll(() => upstream.state.acks).toBe(3);
    expect(sent).toEqual([0, 1, 0]);
  });

  it('缺服務的列：超過一筆收得下的列數就截掉，不讓前台整筆不收', async () => {
    const { link, warnings } = wired(KNOWN);
    const rows = Array.from({ length: 600 }, () => ({ id: 'row-b', services: ['x.svc'] }));
    await report(link, 't1', rows);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('缺服務的列：不在前台清單上的不講；控制字元換掉；一個行程講到上限就停', async () => {
    const { link, warnings } = wired(KNOWN);
    await report(link, 't1', [
      { id: 'ghost', services: ['x.svc'] },
      { id: 'row-b', services: ['假的\n[清單] 另一行'] },
    ]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('不在清單上的列 "ghost"');
    expect(warnings[1]).not.toContain('\n');
    const upstream = await conversation('t2', { maxPending: 400 });
    link.up('t2', upstream.socket);
    for (let i = 0; i < 100; i += 1) {
      upstream.outbox.noteGaps([{ id: 'row-b', services: [`s${String(i)}`] }]);
    }
    await expect.poll(() => upstream.state.acks, { timeout: 10_000 }).toBe(100);
    expect(warnings).toHaveLength(2 + 64);
  });

  it('不在清單上的列記到上限就清掉重記：不會一直長，清掉之後再報會再講', async () => {
    const { link, warnings } = wired(KNOWN);
    const ghosts = Array.from({ length: 65 }, (_, index) => ({
      id: `ghost-${String(index)}`,
      services: ['x.svc'],
    }));
    await report(link, 't1', ghosts);
    expect(warnings).toHaveLength(65);
    await report(link, 't2', ghosts.slice(0, 1));
    expect(warnings).toHaveLength(66);
  });

  it.each([
    ['rows 不是陣列', { rows: 'row-b' }],
    ['列不是物件', { rows: [null] }],
    ['列 id 是空的', { rows: [{ id: '', services: [] }] }],
    ['列 id 太長', { rows: [{ id: 'x'.repeat(513), services: [] }] }],
    ['services 不是陣列', { rows: [{ id: 'row-b', services: 'x' }] }],
    ['服務名是空的', { rows: [{ id: 'row-b', services: [''] }] }],
    ['服務名太長', { rows: [{ id: 'row-b', services: ['x'.repeat(513)] }] }],
    ['服務太多', { rows: [{ id: 'row-b', services: Array.from({ length: 513 }, () => 'x') }] }],
    ['列太多', { rows: Array.from({ length: 513 }, () => ({ id: 'row-b', services: ['x'] })) }],
  ])('缺服務的回報看不懂（%s）：不印、不回條', async (_, bad) => {
    const { link, warnings } = wired(KNOWN);
    const upstream = await conversation('t1');
    const stream = upstream.outbox.stream.bind(upstream.outbox);
    upstream.outbox.stream = () => {
      const frame = { boot: upstream.outbox.boot, seq: 9, kind: 'gaps', ...bad };
      const real = stream().body!.getReader();
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) =>
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)),
          pull: async (controller) => {
            const { value } = await real.read();
            if (value !== undefined) controller.enqueue(value);
          },
        }),
      );
    };
    upstream.outbox.noteGaps([{ id: 'row-b', services: ['好的那一筆'] }]);
    link.up('t1', upstream.socket);
    await expect.poll(() => upstream.state.acks).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('好的那一筆');
  });

  it('對話行程結束（非逐出、非停機）時重讀一次清單補記；同時只有一次在跑', async () => {
    const { link, rereads } = wired({});
    link.down('t1', 'evicted');
    link.down('t1', 'shutdown');
    expect(rereads()).toBe(0);
    link.down('t1', 'crash');
    link.down('t2', 'crash');
    expect(rereads()).toBe(1);
    await expect.poll(() => (link.down('t3', 'heap'), rereads())).toBe(2);
  });
});
