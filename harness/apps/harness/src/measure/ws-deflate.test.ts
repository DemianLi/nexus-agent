import type * as FsPromises from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  OTHER_FRAMES,
  TEXT_FIELD,
  composeEnvelope,
  hostCpu,
  parseProcStatCpu,
  parseProcStatHostBusy,
  parseProcStatusRss,
  plainWireBytes,
  serveUsage,
  slimFrames,
} from './ws-deflate.js';

const fixedFiles = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (path: string, encoding: BufferEncoding) =>
      fixedFiles.get(path) ?? actual.readFile(path, encoding),
  };
});

const STATUS = [
  'Name:\tnode',
  'VmPeak:\t 1304000 kB',
  'VmSize:\t 1203000 kB',
  'VmHWM:\t  752000 kB',
  'VmRSS:\t  732672 kB',
  'RssAnon:\t  650000 kB',
  'RssFile:\t   82672 kB',
  '',
].join('\n');

// utime 是第 14 欄、stime 第 15 欄；行程名同時有空白和 `)`。
const PID_STAT =
  '4242 (node (serve) main) S 1 4242 4242 0 -1 4194304 9100 12 3 4 1234 567 89 90 20 0 11 0 555555 1232896000 183168\n';

const HOST_STAT = [
  'cpu  1000 200 300 50000 4000 50 60 7 8000 900',
  'cpu0 500 100 150 25000 2000 25 30 3 4000 450',
  'intr 123456',
  '',
].join('\n');

describe('ws-deflate 的 /proc 解析', () => {
  it('RSS 是 status 的 VmRSS，換成 byte', () => {
    expect(parseProcStatusRss(STATUS)).toBe(750_256_128);
  });

  it('status 沒有 VmRSS 就拋', () => {
    expect(() => parseProcStatusRss('Name:\tnode\n')).toThrow();
  });

  it('行程的 CPU 秒是 utime＋stime 除以 ticks', () => {
    expect(parseProcStatCpu(PID_STAT, 100)).toBe(18.01);
    expect(parseProcStatCpu(PID_STAT, 250)).toBe(7.204);
  });

  it('整機忙碌秒只加第一行的 user nice system irq softirq steal', () => {
    expect(parseProcStatHostBusy(HOST_STAT, 100)).toBe(16.17);
    expect(parseProcStatHostBusy(HOST_STAT, 250)).toBe(6.468);
  });
});

describe('serveUsage 在 Linux 上讀 /proc', () => {
  it('RSS 與 CPU 秒照 status、stat 的內容算', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    fixedFiles.set('/proc/4242/status', STATUS);
    fixedFiles.set('/proc/4242/stat', PID_STAT);
    try {
      // `getconf CLK_TCK` 是真的跑，Linux 與 macOS 都回 100。
      await expect(serveUsage({ pid: 4242 })).resolves.toEqual({
        memoryBytes: 750_256_128,
        cpuSeconds: 18.01,
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fixedFiles.clear();
    }
  });
});

describe.runIf(process.platform === 'linux')('ws-deflate 讀真的 /proc', () => {
  const self = { pid: process.pid };

  it('RSS 跟這個行程自己回報的同一個量級，CPU 秒讀得到', async () => {
    const usage = await serveUsage(self);
    const rss = process.memoryUsage().rss;
    expect(usage.memoryBytes).toBeGreaterThan(rss / 2);
    expect(usage.memoryBytes).toBeLessThan(rss * 2);
    expect(usage.cpuSeconds).toBeGreaterThan(0);
    const cpu = await hostCpu(self);
    expect(cpu!.host).toBeGreaterThan(cpu!.viewerProcess);
  });
});

/** 手寫的下行訊息：期望值不從被測的編碼器來。 */
function eventText(seq: number, data: unknown, at: number, method = 'messages'): string {
  const event = {
    method,
    params: { namespace: ['n'], timestamp: at, data },
    type: 'event',
    seq,
    event_id: `t:${seq}`,
  };
  return `id: t:${seq}\nevent: ${method}\ndata: ${JSON.stringify(event)}\n\n`;
}

const muxData = (text: string): string => JSON.stringify({ t: 'data', id: 's', text });

const delta = (seq: number, text: string, at: number, run = 'r'): string =>
  muxData(
    eventText(
      seq,
      { event: 'content-block-delta', run_id: run, delta: { type: 'text-delta', text } },
      at,
    ),
  );

const thought = (seq: number, reasoning: string, at: number): string =>
  muxData(
    eventText(
      seq,
      { event: 'content-block-delta', run_id: 'r', delta: { type: 'reasoning-delta', reasoning } },
      at,
    ),
  );

const finish = (seq: number, at: number): string =>
  muxData(eventText(seq, { event: 'message-finish', run_id: 'r' }, at));

const HEAD = JSON.stringify({
  t: 'head',
  id: 's',
  status: 200,
  contentType: 'text/event-stream',
});
const PING = muxData(': ping\n\n');

const sentText = (raw: string): string => (JSON.parse(raw) as { text: string }).text;

const sentEvent = (raw: string) =>
  JSON.parse(/^data: (.*)$/mu.exec(sentText(raw))![1]!) as {
    seq: number;
    event_id?: string;
    params: { timestamp: number; data: { delta?: { text?: string; reasoning?: string } } };
  };

const mergedTexts = (raws: readonly string[]): string[] =>
  raws.map((raw) => {
    const found = sentEvent(raw).params.data.delta;
    return found?.text ?? found?.reasoning ?? '（收尾）';
  });

describe('plainWireBytes', () => {
  it('標頭照長度分三級', () => {
    expect(plainWireBytes(['x'.repeat(125)])).toBe(127);
    expect(plainWireBytes(['x'.repeat(126)])).toBe(130);
    expect(plainWireBytes(['x'.repeat(65_535)])).toBe(65_539);
    expect(plainWireBytes(['x'.repeat(65_536)])).toBe(65_546);
    expect(plainWireBytes(['中', 'x'])).toBe(8);
  });
});

describe('composeEnvelope', () => {
  const raws = [HEAD, delta(7, '甲\n', 100), delta(8, '"', 101), thought(9, '想', 102), PING];
  const composition = composeEnvelope(raws);

  it('各欄位加起來等於上線位元組', () => {
    const sum = Object.values(composition.fields).reduce((total, bytes) => total + bytes, 0);
    expect(sum).toBe(plainWireBytes(raws));
    expect(composition.messages).toBe(5);
    expect(composition.deltas).toBe(3);
  });

  it('各欄位是上線的樣子：鍵帶跳脫，文字經過兩層跳脫', () => {
    // 甲\n → 3＋\\\\n 3 byte；" → \\\" 4 byte；想 3 byte。
    expect(composition.fields[TEXT_FIELD]).toBe(13);
    // 一顆 `\"seq\":7` 是 9 byte（兩個引號各多一個反斜線）。
    expect(composition.fields['`seq`']).toBe(27);
    expect(composition.fields['`event_id`']).toBe(3 * '\\"event_id\\":\\"t:7\\"'.length);
    expect(composition.fields['SSE `id:` 行']).toBe(3 * 'id: t:7\\n'.length);
    expect(composition.fields['SSE `event:` 行']).toBe(3 * 'event: messages\\n'.length);
  });

  it('不是文字增量的整顆另記', () => {
    expect(composeEnvelope([HEAD, PING, finish(1, 1)]).fields).toEqual({
      [OTHER_FRAMES]: plainWireBytes([HEAD, PING, finish(1, 1)]),
    });
  });

  it('一段 data 裝了兩顆 frame 就拋，不悄悄只算一顆', () => {
    const one = sentText(delta(1, 'a', 1));
    expect(() => composeEnvelope([muxData(one + one)])).toThrow();
  });
});

describe('slimFrames', () => {
  const raws = [HEAD, delta(1, '甲', 1000), PING, finish(2, 1001)];

  it('什麼都不開，輸出跟輸入逐位元組相同', () => {
    expect(slimFrames(raws, {}).raws).toEqual(raws);
    expect(slimFrames(raws, {}).addedDelaysMs).toEqual([0]);
  });

  it('三種去重複各只拿掉自己那一份', () => {
    const [one] = [delta(1, '甲', 1000)];
    const full = sentText(one!);
    const only = (slimming: Parameters<typeof slimFrames>[1]) =>
      sentText(slimFrames([one!], slimming).raws[0]!);
    expect(only({ dropIdLine: true })).toBe(full.replace('id: t:1\n', ''));
    expect(only({ dropEventId: true })).toBe(full.replace(',"event_id":"t:1"', ''));
    expect(only({ dropEventLine: true })).toBe(full.replace('event: messages\n', ''));
  });

  it('不是增量的事件也去掉重複編號', () => {
    const full = sentText(finish(2, 1001));
    const slim = slimFrames([finish(2, 1001)], { dropIdLine: true, dropEventId: true }).raws;
    expect(sentText(slim[0]!)).toBe(full.replace('id: t:2\n', '').replace(',"event_id":"t:2"', ''));
  });

  it('窗內的增量併成一顆，沿用第一顆的編號與時刻', () => {
    const merged = slimFrames(
      [delta(1, '甲', 1000), delta(2, '乙', 1010), delta(3, '丙', 1049), delta(4, '丁', 1050)],
      { windowMs: 50 },
    );
    expect(mergedTexts(merged.raws)).toEqual(['甲乙丙', '丁']);
    expect(sentEvent(merged.raws[0]!)).toMatchObject({
      seq: 1,
      event_id: 't:1',
      params: { timestamp: 1000 },
    });
    // 第一窗 1050 送出；最後一顆自己一窗，等滿 50。
    expect(merged.addedDelaysMs).toEqual([50, 40, 1, 50]);
  });

  it('不能併的事件讓前一窗提早送出，順序不變', () => {
    const merged = slimFrames([delta(1, '甲', 1000), finish(2, 1020)], { windowMs: 50 });
    expect(mergedTexts(merged.raws)).toEqual(['甲', '（收尾）']);
    expect(merged.addedDelaysMs).toEqual([20]);
  });

  it('不是事件的訊息讓前一窗先送出、本身原樣', () => {
    const merged = slimFrames([delta(1, '甲', 1000), PING, delta(2, '乙', 1010)], {
      windowMs: 50,
    });
    expect(merged.raws[1]).toBe(PING);
    expect(merged.raws).toHaveLength(3);
    expect(merged.addedDelaysMs).toEqual([50, 50]);
  });

  it('換了回覆或增量種類就不併；推理照樣併推理', () => {
    const merged = slimFrames(
      [
        thought(1, '想', 1000),
        thought(2, '好', 1001),
        delta(3, '甲', 1002),
        delta(4, '乙', 1003, 'other'),
      ],
      { windowMs: 50 },
    );
    expect(mergedTexts(merged.raws)).toEqual(['想好', '甲', '乙']);
    expect(sentEvent(merged.raws[0]!).params.data.delta).toEqual({
      type: 'reasoning-delta',
      reasoning: '想好',
    });
    expect(merged.addedDelaysMs).toEqual([2, 1, 1, 50]);
  });
});

describe('slimFrames 的併與不併', () => {
  const textDelta = { type: 'text-delta', text: '甲' };
  const custom = (params: object, method = 'messages', id = 's'): string => {
    const event = { method, params, type: 'event', seq: 1 };
    const text = `event: ${method}\ndata: ${JSON.stringify(event)}\n\n`;
    return JSON.stringify({ t: 'data', id, text });
  };
  const params = (over: object = {}, data: object = {}) => ({
    namespace: ['n'],
    timestamp: 1000,
    node: 'a',
    data: { event: 'content-block-delta', run_id: 'r', delta: textDelta, ...data },
    ...over,
  });
  const count = (second: string): number =>
    slimFrames([custom(params()), second], { windowMs: 50 }).raws.length;

  it('同一串流、namespace、node、回覆、種類才併', () => {
    expect(count(custom(params()))).toBe(1);
    expect(count(custom(params(), 'messages', 'other'))).toBe(2);
    expect(count(custom(params({ namespace: ['m'] })))).toBe(2);
    expect(count(custom(params({ node: 'b' })))).toBe(2);
    expect(count(custom(params({}, { run_id: 'q' })))).toBe(2);
  });

  it('工具引數的增量、別的 method 不算文字增量，不併也不改', () => {
    const block = custom(params({}, { delta: { type: 'block-delta', fields: {} } }));
    const other = custom(params(), 'tools');
    expect(slimFrames([block, block, other, other], { windowMs: 50 }).raws).toEqual([
      block,
      block,
      other,
      other,
    ]);
    expect(composeEnvelope([block, other]).deltas).toBe(0);
  });

  it('沒有 event_id 的事件去掉 event_id 後不會長出 id 行', () => {
    const raw = custom(params());
    expect(slimFrames([raw], { dropEventId: true }).raws).toEqual([raw]);
  });

  it('沒帶 timestamp 的事件不催前一窗', () => {
    const untimed = custom({ namespace: [], data: { cause: 'crash' } }, 'process-down');
    expect(slimFrames([custom(params()), untimed], { windowMs: 50 }).addedDelaysMs).toEqual([50]);
  });
});
