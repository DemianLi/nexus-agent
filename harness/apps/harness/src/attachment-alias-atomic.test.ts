/**
 * 檔名別名換新時是原子的：先連到暫存名、再 `rename` 蓋過去，
 * 絕不「先刪別名、再建」——那樣中間有一段時間模型讀這個路徑會讀不到。檔案系統的呼叫順序用包一層的 `fs/promises` 記下來。
 *
 * 這個檔不驗斷電，不等 `fsync`。每條測試的 `store`、紀錄與開關是它自己的一份，紀錄照路徑歸戶：
 * 逾時後還在跑的那條碰不到下一條。
 */

import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

interface Fixture {
  readonly home: string;
  /** 落在這個 home 底下的 `link`、`unlink`、`rename`。 */
  readonly calls: string[];
  renameDoesNothing: boolean;
}

const fixtures: Fixture[] = [];

const ownerOf = (path: string) => fixtures.find(({ home }) => path.startsWith(`${home}/`));

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withoutFsync } = await import('./no-fsync.testkit.js');
  const actual = withoutFsync(await importOriginal());
  return {
    ...actual,
    link: async (from: string, to: string) => {
      ownerOf(to)?.calls.push(`link ${to}`);
      return actual.link(from, to);
    },
    unlink: async (path: string) => {
      ownerOf(path)?.calls.push(`unlink ${path}`);
      return actual.unlink(path);
    },
    rename: async (from: string, to: string) => {
      const owner = ownerOf(to);
      owner?.calls.push(`rename ${to}`);
      // 模擬 POSIX「兩邊已經是同一個 inode 時 rename 什麼都不做、回成功」：暫存名會留著。
      if (owner?.renameDoesNothing) return;
      return actual.rename(from, to);
    },
  };
});

const { AttachmentStore, attachmentsRootOf } = await import('./attachment-store.js');

function setup() {
  const home = temps.tempDir('nexus-alias-', { base: '/var/tmp' });
  const fixture: Fixture = { home, calls: [], renameDoesNothing: false };
  fixtures.push(fixture);
  return { fixture, store: new AttachmentStore(attachmentsRootOf(home)) };
}

describe('別名換新是原子的（#1352）', () => {
  it('物件被刪掉重建後重傳：別名是 rename 蓋過去的，沒有對別名 unlink，也沒有「先刪再建」', async () => {
    const { fixture, store } = setup();
    const { calls } = fixture;
    const body = Buffer.from('hello world');
    const ref = await store.save({ data: body, name: 'a.txt' });
    const digest = ref.attachmentId.slice('sha256:'.length);
    const object = join(store.rootDir, 'file-objects', digest.slice(0, 2), digest);
    const alias = store.pathOf(ref);
    await rm(object);
    calls.length = 0;

    await store.save({ data: body, name: 'a.txt' });

    expect(calls).toContain(`rename ${alias}`);
    expect(calls).not.toContain(`unlink ${alias}`);
    // 取代之前，別名的位置上沒有發生過「連結別名本身」以外的刪除。
    const renameAt = calls.indexOf(`rename ${alias}`);
    const tempLinkAt = calls.findIndex(
      (call, index) => index < renameAt && call.startsWith('link ') && call.includes('/staging/'),
    );
    expect(tempLinkAt).toBeGreaterThanOrEqual(0);
  });

  it('rename 什麼都不做（兩邊碰巧已是同一個 inode）時，暫存名也不會留在 staging/', async () => {
    const { fixture, store } = setup();
    const body = Buffer.from('hello world');
    const ref = await store.save({ data: body, name: 'a.txt' });
    const digest = ref.attachmentId.slice('sha256:'.length);
    await rm(join(store.rootDir, 'file-objects', digest.slice(0, 2), digest));
    fixture.renameDoesNothing = true;

    await store.save({ data: body, name: 'a.txt' });

    expect(fixture.calls.some((call) => call.startsWith('rename '))).toBe(true);
    expect(await readdir(join(store.rootDir, 'staging'))).toEqual([]);
  });
});
