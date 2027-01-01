/**
 * per-thread 整合測試：攔工具的列啟動時壞、之後修好又壞，對照快照跟著對話行程的結果走，不用重啟
 * （[#4782](https://github.com/DemianLi/nexus-agent/issues/4782)）。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  COMPOSITION_MODES,
  replies,
  SUPERVISOR,
  turn,
  usePerThread,
} from './per-thread.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';

const { start, clientOf, temps } = usePerThread();

const LATE: ServiceRow = { id: 'row-gate', restricts: true, failsLate: 'source' };
const APPLY: ServiceRow = { id: 'row-gate', restricts: true, failsApply: true };

async function serve(row: ServiceRow, composition: boolean) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-recovers-')));
  temps.trackTemp(dir);
  const fixed = join(dir, 'fixed');
  const running = await start(
    [{ content: '開起來了。' }],
    serviceRowsPatch(dir, [{ ...row, fixedBy: fixed }]),
    undefined,
    [],
    { dir, composition },
  );
  const client = await clientOf(await running.loginUrl(1));
  return {
    running,
    rewrite: async (change: (good: string) => string) => {
      const file = join(dir, 'row-gate.mjs');
      await writeFile(file, change(await readFile(file, 'utf8')));
    },
    /** 改 `--patch` 裡這一列的設定。 */
    async configure(config: string) {
      const file = join(dir, 'script.patch.yml');
      const text = await readFile(file, 'utf8');
      const name = `      name: '${join(dir, 'row-gate.mjs')}'\n`;
      expect(text).toContain(name);
      await writeFile(file, text.replace(name, `${name}      config: ${config}\n`));
    },
    fix: () => writeFile(fixed, ''),
    breakAgain: () => rm(fixed),
    /** 開一條對話、講一句；被拒是 `false`。 */
    async opens(thread: string): Promise<boolean> {
      const state = await turn(client, thread, '你好').catch((error: unknown) => {
        expect(error).toMatchObject({ name: 'WireRejectedError' });
        return undefined;
      });
      if (state === undefined) return false;
      expect(replies(state)).toContain('開起來了。');
      return true;
    },
    async saved(): Promise<string | undefined> {
      const text = await readFile(join(running.home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8');
      return (JSON.parse(text) as PluginSnapshot).rows.find(({ id }) => id === 'row-gate')?.saved
        .state;
    },
  };
}

const APPLY_HEAD = 'empty, late }) => {';
/** 掛上過之後換成的另一份模組。 */
const BROKEN: Record<string, (good: string) => string> = {
  模組載不進來: () => 'export const = ;',
  設定驗不過: (good) =>
    good.replace('config, reload', 'config: z.strictObject({ need: z.string() }), reload'),
  行程直接結束: (good) => good.replace(APPLY_HEAD, `${APPLY_HEAD}\n  process.exit(3);`),
};

describe.skipIf(SUPERVISOR === undefined)('per-thread：攔截的列修好、又壞（#4782）', () => {
  describe.each(COMPOSITION_MODES)('組合模式 %s', (composition) => {
    it.each([
      ['組 thread 時才掉', LATE],
      ['apply 因外部原因失敗', APPLY],
    ])(
      '%s：壞是 dropped，修好後開得了一條就是 mounted，又壞之後第一條被拒就是 dropped',
      async (_, row) => {
        const { fix, breakAgain, opens, saved } = await serve(row, composition);
        expect(await opens('thread-a')).toBe(false);
        expect(await saved()).toBe('dropped');
        await fix();
        // 修好前就起的預熱行程可能還是開不了，最多試到它換掉。
        await expect
          .poll(() => opens(`thread-b-${String(Date.now())}`), { timeout: 60_000 })
          .toBe(true);
        await expect.poll(saved, { timeout: 10_000 }).toBe('mounted');
        await breakAgain();
        await expect
          .poll(() => opens(`thread-c-${String(Date.now())}`), { timeout: 60_000 })
          .toBe(false);
        await expect.poll(saved, { timeout: 10_000 }).toBe('dropped');
      },
      180_000,
    );

    it.each(Object.keys(BROKEN))(
      '掛上過之後換成「%s」：新行程掛不上它，快照寫回 dropped',
      async (kind) => {
        const { fix, rewrite, opens, saved } = await serve(APPLY, composition);
        expect(await opens('thread-a')).toBe(false);
        await fix();
        await expect
          .poll(() => opens(`thread-b-${String(Date.now())}`), { timeout: 60_000 })
          .toBe(true);
        await expect.poll(saved, { timeout: 10_000 }).toBe('mounted');
        await rewrite(BROKEN[kind]!);
        // 第一條還可能綁到換掉之前就起的預熱行程。
        for (const thread of ['thread-c', 'thread-d']) await opens(thread).catch(() => undefined);
        await expect.poll(saved, { timeout: 10_000 }).toBe('dropped');
      },
      180_000,
    );

    it('掛上過之後改設定，新設定讓對話行程直接結束：快照寫回 dropped', async () => {
      const { fix, rewrite, configure, opens, saved } = await serve(APPLY, composition);
      expect(await opens('thread-a')).toBe(false);
      await fix();
      await expect
        .poll(() => opens(`thread-b-${String(Date.now())}`), { timeout: 60_000 })
        .toBe(true);
      await expect.poll(saved, { timeout: 10_000 }).toBe('mounted');
      const exits = 'if (late === 2) tools.threadSource(() => process.exit(3));';
      await rewrite((good) => good.replace(APPLY_HEAD, `${APPLY_HEAD}\n  ${exits}`));
      // 先用掉載著舊模組的預熱行程：它會替新設定回報一次掛上。
      for (const thread of ['thread-c', 'thread-d', 'thread-e']) {
        expect(await opens(thread)).toBe(true);
      }
      await configure('{ late: 2 }');
      for (const thread of ['thread-f', 'thread-g']) await opens(thread).catch(() => undefined);
      await expect.poll(saved, { timeout: 10_000 }).toBe('dropped');
    }, 180_000);
  });

  // 組合模式的葉子掛不了函式插件，所以只有沒開組合模式的。
  it('插件自己停用的列：開了對話還是 disabled', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-recovers-')));
    temps.trackTemp(dir);
    const file = join(dir, 'row-gate.mjs');
    await writeFile(
      file,
      `import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
export const manifest = {
  id: 'row-gate', version: '1.0.0', owner: 't', provides: [], consumes: [],
  config: z.strictObject({}), reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
};
export const apply = (ctx) => { ctx.fiber.dispose(); };
`,
      { mode: 0o600 },
    );
    const running = await start(
      [{ content: '開起來了。' }],
      `- insert:\n    - id: row-gate\n      name: '${file}'\n`,
      undefined,
      [],
      { dir },
    );
    const client = await clientOf(await running.loginUrl(1));
    const saved = async () =>
      (
        JSON.parse(
          await readFile(join(running.home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8'),
        ) as PluginSnapshot
      ).rows.find(({ id }) => id === 'row-gate')?.saved.state;
    expect(await saved()).toBe('disabled');
    for (const thread of ['thread-a', 'thread-b']) {
      expect(replies(await turn(client, thread, '你好'))).toContain('開起來了。');
    }
    // 回報比回答晚到也等得到。
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await saved()).toBe('disabled');
  }, 120_000);
});
