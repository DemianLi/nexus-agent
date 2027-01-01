/**
 * per-thread 整合測試：組合模式下啟動警告說的，跟之後開對話的結果不衝突。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WireClient } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

const { start, clientOf, temps } = usePerThread();

const ZOD = import.meta.resolve('zod');

const HOOKS = "hooks: { 'tools:gate': { input: empty, output: empty } },";
const RESERVED =
  "handles.tools.register({ name: 'write_file', description: 'x', schema: empty, execute: () => ({ ok: true, content: '' }) });";

interface Plugin {
  readonly id: string;
  readonly consumes?: string;
  readonly provides?: string;
  readonly apply?: string;
  readonly hooks?: boolean;
  /** 清單上那一列的設定，YAML 行內物件。 */
  readonly config?: string;
}

const source = ({ id, consumes = '', provides = '', apply = '', hooks }: Plugin): string => `
import { z } from '${ZOD}';
const empty = z.strictObject({});
export const manifest = {
  id: '${id}', version: '1.0.0', owner: 't', capabilities: [],
  consumes: [${consumes}], provides: [${provides}], ${hooks === true ? HOOKS : ''}
  config: empty, reload: { code: 'restart', config: 'next-thread' }, contract: 'v2',
};
export function apply(handles) { ${apply} }
`;

type Mode = 'composition' | 'no-composition' | 'single';

/** 在 `dir` 起一台 serve，清單多掛這幾顆。同一個 `dir` 再起一次就是重啟。 */
async function boot(dir: string, mode: Mode, plugins: readonly Plugin[], extraRows = '') {
  await mkdir(join(dir, 'workspace'), { recursive: true });
  const rows = plugins.length === 0 ? [] : ['- insert:'];
  for (const plugin of plugins) {
    const file = join(dir, `${plugin.id}.mjs`);
    await writeFile(file, source(plugin), { mode: 0o600 });
    rows.push(`    - id: ${plugin.id}`, `      name: '${file}'`);
    if (plugin.config !== undefined) rows.push(`      config: ${plugin.config}`);
  }
  const running = await start(
    [{ content: '答了。' }],
    `${rows.join('\n')}\n${extraRows}`,
    undefined,
    [],
    {
      dir,
      composition: mode === 'composition',
      ...(mode === 'single' && { single: true }),
      serveArgs: ['--workspace', join(dir, 'workspace')],
    },
  );
  return { running, client: await clientOf(await running.loginUrl(1)) };
}

async function newDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-warning-')));
  temps.trackTemp(dir);
  return dir;
}

type Opened = '答了。' | '開不起來';

async function open(client: WireClient, thread: string): Promise<Opened> {
  const state = await turn(client, thread, '你好').catch((error: unknown) => {
    expect(error).toMatchObject({ name: 'WireRejectedError' });
    return undefined;
  });
  if (state === undefined) return '開不起來';
  expect(replies(state)).toContain('答了。');
  return '答了。';
}

/** 起一台、讀啟動警告、開一條對話。 */
async function observe(mode: Mode, plugins: readonly Plugin[], extraRows = '') {
  const { running, client } = await boot(await newDir(), mode, plugins, extraRows);
  // 前台印完警告才印網址；對話行程也各印一段，所以只取網址之前、前台先印的那一段。
  const lines = running.log().split('\n');
  const at = lines.findIndex((line) => line.includes('列沒有掛上'));
  const header = lines[at] ?? '';
  const row = (id: string) => lines.find((line) => line.includes(`  ${id}（`)) ?? '';
  const opened = await open(client, 'thread-1');
  return { header, row, opened, all: () => running.log() };
}

const MAY_CLOSE = '所有對話可能打不開，結果以對話行程的日誌為準';
const UNCHANGED = '警告：1 列沒有掛上，其餘照樣起來：';
const THROWS: Plugin = { id: 'acme-throws', apply: "throw new Error('ACME 壞了');" };
const TOO_OLD: Plugin = { id: 'acme-old', consumes: "{ token: 'fs', range: '^1.0.0' }" };

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：啟動警告跟開對話不衝突（#4707）',
  () => {
    it.each([
      ['apply 拋錯', THROWS, 'ACME 壞了'],
      ['要的服務版本不合', TOO_OLD, '服務 fs 是 ^1.0.0'],
    ])(
      '%s：說所有對話可能打不開、指名列與原因；重啟前開過的與新的對話都開不起來，日誌指名那一列',
      async (_, plugin, reason) => {
        const dir = await newDir();
        const before = await boot(dir, 'composition', []);
        expect(await open(before.client, 'thread-old')).toBe('答了。');
        signalPid(before.running.pid, 'SIGTERM');
        await new Promise((resolve) => before.running.child.once('exit', resolve));

        const { running, client } = await boot(dir, 'composition', [plugin]);
        const startup = running.log();
        expect(startup).toContain(`警告：1 列沒有掛上，${MAY_CLOSE}：`);
        const warned = startup.split('\n').find((line) => line.includes(`  ${plugin.id}（`));
        expect(warned).toContain('〔可能擋對話〕');
        expect(warned).toContain(reason);
        for (const thread of ['thread-old', 'thread-new']) {
          expect(await open(client, thread), thread).toBe('開不起來');
          await expect
            .poll(() => running.log().split(`[thread] "${thread}" 建不起來`)[1] ?? '')
            .toContain(plugin.id);
        }
        expect(running.log()).not.toContain('其餘照樣起來');
      },
      180_000,
    );

    it('缺的服務只有對話行程才有：說可能，對話照開', async () => {
      const seen = await observe('composition', [
        { id: 'acme-memory', consumes: "{ token: 'memory', range: '^1.0.0' }" },
      ]);
      expect(seen.header).toContain(MAY_CLOSE);
      expect(seen.row('acme-memory')).toContain('〔可能擋對話〕');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it.each<[string, readonly Plugin[], string]>([
      ['缺的服務沒有人提供', [{ id: 'acme-row', consumes: "{ token: 'x', range: '*' }" }], ''],
      ['設定寫錯', [{ id: 'acme-row', config: '{ typo: 1 }' }], ''],
      [
        '送進內核之前就被拒收',
        [{ ...TOO_OLD, id: 'acme-row', provides: "{ token: 'tools', version: '2.0.0' }" }],
        '',
      ],
      [
        '清單沒掛落盤而要 sessionDurability',
        [{ id: 'acme-row', consumes: "{ token: 'sessionDurability', range: '*' }" }],
        '- id: session-persistence\n  disabled: true\n',
      ],
      [
        '組 thread 時才撞名',
        [{ id: 'acme-row', consumes: "{ token: 'tools', range: '*' }", apply: RESERVED }],
        '',
      ],
    ])(
      '%s：不說可能打不開，對話照開',
      async (_, plugins, extraRows) => {
        const seen = await observe('composition', plugins, extraRows);
        expect(seen.header).toMatch(/警告：1 列沒有掛上：$/u);
        expect(seen.row('acme-row')).not.toContain('〔');
        expect(seen.opened).toBe('答了。');
        // 對話行程（含預熱的）印的那一段也算在內。
        expect(seen.all()).not.toContain('其餘照樣起來');
      },
      120_000,
    );

    it('選配依賴版本不合：沒有警告，對話照開', async () => {
      const seen = await observe('composition', [
        { id: 'acme-row', consumes: "{ token: 'fs', range: '^1.0.0', optional: true }" },
      ]);
      expect(seen.all()).not.toContain('列沒有掛上');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it.each<[Mode, string]>([
      ['composition', MAY_CLOSE],
      ['no-composition', '在修好或停用標〔擋對話〕的列之前，所有對話都打不開'],
      ['single', '在修好或停用標〔擋對話〕的列之前，所有對話都打不開'],
    ])(
      '會攔工具的列掛不上（%s）：說會擋對話，也真的擋',
      async (mode, header) => {
        const seen = await observe(mode, [{ ...THROWS, hooks: true }]);
        expect(seen.header).toContain(header);
        expect(seen.row('acme-throws')).toContain('〔擋對話〕掛上時失敗：ACME 壞了');
        expect(seen.opened).toBe('開不起來');
        expect(seen.all()).not.toContain('其餘照樣起來');
      },
      120_000,
    );

    it('會攔工具的列送進內核之前就被拒收（組合模式）：對話行程印的那一段也說會擋', async () => {
      const seen = await observe('composition', [
        {
          id: 'acme-gate',
          provides: "{ token: 'memory', version: '1.0.0' }",
          apply: 'return { memory: {} };',
          hooks: true,
        },
      ]);
      expect(seen.opened).toBe('開不起來');
      await expect.poll(() => seen.all()).toMatch(/ {2}acme-gate（[^）]*）〔擋對話〕/u);
      expect(seen.all()).not.toContain('其餘照樣起來');
    }, 120_000);

    it.each<Mode>(['no-composition', 'single'])(
      '一般的列掛不上（%s）：整段訊息照舊，對話照開',
      async (mode) => {
        const seen = await observe(mode, [THROWS]);
        expect(seen.header.endsWith(UNCHANGED)).toBe(true);
        expect(seen.row('acme-throws')).toContain('.mjs）掛上時失敗：ACME 壞了');
        expect(seen.opened).toBe('答了。');
      },
      120_000,
    );
  },
);
