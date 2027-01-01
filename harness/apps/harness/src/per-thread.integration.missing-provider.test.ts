/**
 * per-thread 整合測試：清單上少了別的列要用的服務（[#4683](https://github.com/DemianLi/nexus-agent/issues/4683)）。
 * 經真的監督行程、組合行程與對話行程，新對話照開、只少用它的列，serve 的日誌講得出來；擋得住工具的列少了就不開。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import type { Running } from './per-thread.fixture.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';

const { start, clientOf, temps } = usePerThread();

const A: ServiceRow = { id: 'row-a', provides: ['a.svc'] };
const B: ServiceRow = { id: 'row-b', needs: ['a.svc'], provides: ['b.svc'] };
const C: ServiceRow = { id: 'row-c', needs: ['b.svc'] };
const OTHER: ServiceRow = { id: 'row-other' };

async function serve(rows: readonly ServiceRow[], composition = true) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-missing-')));
  temps.trackTemp(dir);
  let listed = serviceRowsPatch(dir, rows);
  const running = await start([{ content: '開起來了。' }], listed, undefined, [], {
    dir,
    composition,
  });
  const client = await clientOf(await running.loginUrl(1));
  const patch = join(dir, 'script.patch.yml');
  return {
    running,
    client,
    /** 直接改 `--patch` 檔，把插入的列換成這幾列。 */
    async edit(next: readonly ServiceRow[]): Promise<void> {
      const text = await readFile(patch, 'utf8');
      expect(text).toContain(listed);
      const replaced = serviceRowsPatch(dir, next);
      await writeFile(patch, text.replace(listed, replaced), 'utf8');
      listed = replaced;
    },
    /** 開一條對話、講一句，回這幾列裡掛上了的。 */
    async mounted(thread: string): Promise<string[]> {
      expect(replies(await turn(client, thread, '你好'))).toContain('開起來了。');
      const found: string[] = [];
      for (const { id } of rows) {
        const reply = await client.slashRun(thread, `/${id}`).catch(() => undefined);
        if (reply?.kind === 'success' && reply.text === `${id} 在`) found.push(id);
      }
      return found;
    },
  };
}

const linesOf = (running: Running, ...parts: readonly string[]): string[] =>
  running
    .log()
    .split('\n')
    .filter((line) => parts.every((part) => line.includes(part)));

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：清單上少了提供者（#4683）',
  () => {
    it('拿掉提供者：連開三條都開得了，只少用它的列與只靠那些列的；日誌只講一次；加回來下一條就完整', async () => {
      const { running, edit, mounted } = await serve([A, B, C, OTHER]);
      expect(await mounted('thread-full')).toEqual(['row-a', 'row-b', 'row-c', 'row-other']);
      await edit([B, C, OTHER]);
      for (const thread of ['thread-1', 'thread-2', 'thread-3']) {
        expect(await mounted(thread), thread).toEqual(['row-other']);
      }
      await expect.poll(() => linesOf(running, '[清單]', 'row-b', 'a.svc')).toHaveLength(1);
      await expect.poll(() => linesOf(running, '[清單]', 'row-c', 'b.svc')).toHaveLength(1);
      await edit([A, B, C, OTHER]);
      expect(await mounted('thread-back')).toEqual(['row-a', 'row-b', 'row-c', 'row-other']);
      await edit([B, C, OTHER]);
      expect(await mounted('thread-again')).toEqual(['row-other']);
      await expect.poll(() => linesOf(running, '[清單]', 'row-b', 'a.svc')).toHaveLength(2);
    }, 240_000);

    it('提供者被內核拒收（宣告提供宿主的 memory）：前台的樹看不出來，日誌照樣指名兩列，只講一次', async () => {
      const { running, mounted } = await serve([
        { id: 'row-a', provides: ['memory', 'a.svc'] },
        B,
        OTHER,
      ]);
      for (const thread of ['thread-1', 'thread-2', 'thread-3']) {
        expect(await mounted(thread), thread).toEqual(['row-other']);
      }
      await expect.poll(() => linesOf(running, '[清單]', 'row-b', '缺服務 a.svc')).toHaveLength(1);
      expect(linesOf(running, '[清單]', 'row-a', '內核不收')).toHaveLength(1);
      expect(running.log()).not.toContain('整棵樹逾時');
    }, 180_000);

    it('同時靠 memory 與被拿掉的提供者：只講一行，不說缺 memory', async () => {
      const both: ServiceRow = { id: 'row-b', needs: ['memory', 'a.svc'] };
      const { running, edit, mounted } = await serve([A, both, OTHER]);
      expect(await mounted('thread-full')).toEqual(['row-a', 'row-b', 'row-other']);
      await edit([both, OTHER]);
      for (const thread of ['thread-1', 'thread-2', 'thread-3']) {
        expect(await mounted(thread), thread).toEqual(['row-other']);
      }
      await expect.poll(() => linesOf(running, '[清單]', 'row-b', 'a.svc')).toHaveLength(1);
      expect(linesOf(running, '[清單]', 'row-b', 'memory')).toEqual([]);
    }, 180_000);

    it('提供者的設定寫錯：對話照開，少它與用它的列，日誌兩列都指名', async () => {
      const { running, mounted } = await serve([{ ...A, config: '{ typo: 1 }' }, B, OTHER]);
      expect(await mounted('thread-1')).toEqual(['row-other']);
      expect(linesOf(running, 'row-a（').length).toBeGreaterThan(0);
      expect(linesOf(running, 'row-b', 'a.svc').length).toBeGreaterThan(0);
    }, 180_000);

    it.each<[string, readonly ServiceRow[], string, string]>([
      ['直接用它', [{ ...B, restricts: true }, OTHER], 'row-b', 'a.svc'],
      ['隔一層', [B, { ...C, restricts: true }, OTHER], 'row-c', 'b.svc'],
    ])(
      '少掉的列擋得住工具（%s）：對話不開，訊息指名那一列與缺的服務',
      async (_, rows, id, service) => {
        const { running, client } = await serve(rows);
        await expect(turn(client, 'thread-gate', '你好')).rejects.toMatchObject({
          name: 'WireRejectedError',
        });
        await expect
          .poll(() => running.log().split('[thread] "thread-gate" 建不起來')[1] ?? '')
          .toMatch(new RegExp(`${id}（[^\\n]*${service.replace('.', '\\.')}`, 'u'));
      },
      180_000,
    );

    it('必要依賴繞成一圈：照舊不開', async () => {
      const { client } = await serve([
        { id: 'row-x', provides: ['x.svc'], needs: ['y.svc'] },
        { id: 'row-y', provides: ['y.svc'], needs: ['x.svc'] },
      ]);
      // 整份退回時連必掛的 system-prompt 也掛不上。
      await expect(turn(client, 'thread-ring', '你好')).rejects.toMatchObject({
        name: 'WireRejectedError',
      });
    }, 180_000);

    it.each([
      ['source', true],
      ['source', false],
      ['reserved-tool', true],
      ['reserved-tool', false],
    ] as const)(
      '組 thread 時才掉（%s，組合模式 %s）：擋得住工具的不開、指名那一列',
      async (failsLate, composition) => {
        const { running, client } = await serve(
          [{ id: 'row-late', restricts: true, failsLate }],
          composition,
        );
        await expect(turn(client, 'thread-late', '你好')).rejects.toMatchObject({
          name: 'WireRejectedError',
        });
        await expect
          .poll(() => running.log().split('[thread] "thread-late" 建不起來')[1] ?? '')
          .toContain('row-late');
      },
      180_000,
    );

    it('組 thread 時才掉、不擋工具的列：對話照開', async () => {
      const { mounted } = await serve([{ id: 'row-late', failsLate: 'source' }, OTHER]);
      expect(await mounted('thread-late')).toEqual(['row-other']);
    }, 180_000);
  },
);
