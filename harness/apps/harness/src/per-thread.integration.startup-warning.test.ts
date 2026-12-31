/**
 * per-thread 整合測試：組合模式下啟動警告說的（哪一列讓對話打不開），跟之後開對話的結果一致。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';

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

/** 起一台組合模式的 serve，清單多掛這幾顆；回啟動警告那一段與開一條對話的結果。 */
async function observe(...plugins: readonly Plugin[]) {
  return observeWith({}, ...plugins);
}

/** `composition: false` 起的是沒開組合模式的 per-thread。 */
async function observeWith(
  options: { readonly composition?: boolean; readonly extraRows?: string },
  ...plugins: readonly Plugin[]
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-warning-')));
  temps.trackTemp(dir);
  await mkdir(join(dir, 'workspace'), { recursive: true });
  const rows = ['- insert:'];
  for (const plugin of plugins) {
    const file = join(dir, `${plugin.id}.mjs`);
    await writeFile(file, source(plugin), { mode: 0o600 });
    rows.push(`    - id: ${plugin.id}`, `      name: '${file}'`);
  }
  const running = await start(
    [{ content: '答了。' }],
    `${rows.join('\n')}\n${options.extraRows ?? ''}`,
    undefined,
    [],
    {
      dir,
      composition: options.composition ?? true,
      serveArgs: ['--workspace', join(dir, 'workspace')],
    },
  );
  const client = await clientOf(await running.loginUrl(1));
  const lines = running.log().split('\n');
  const headers = lines.filter((line) => line.includes('列沒有掛上'));
  // 前台的標頭一定講其餘的列怎樣；對話行程的那一段不講，跳過。
  const header = headers.find((line) => !line.endsWith('列沒有掛上：')) ?? '';
  const row = (id: string) => lines.find((line) => line.includes(`  ${id}（`)) ?? '';
  const opened = await turn(client, 'thread-1', '你好').then(
    (state) => replies(state).join(),
    () => '開不起來',
  );
  // 對話行程在開對話之前印的那幾段也算進來。
  const all = () => running.log();
  return { header, row, opened, all };
}

const CLOSES = '在修好或停用標〔擋對話〕的列之前，所有對話都打不開';

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：啟動警告跟開對話一致（#4707）',
  () => {
    it('apply 拋錯：標擋對話、指名列與原因，對話開不起來', async () => {
      const seen = await observe({ id: 'acme-throws', apply: "throw new Error('ACME 壞了');" });
      expect(seen.header).toContain(CLOSES);
      expect(seen.header).not.toContain('其餘照樣起來');
      expect(seen.row('acme-throws')).toContain('〔擋對話〕掛上時失敗：ACME 壞了');
      expect(seen.opened).toBe('開不起來');
    }, 120_000);

    it('缺的服務只有對話行程有（含隔一層）：不說擋也不說照樣起來，對話開得起來', async () => {
      const seen = await observe(
        {
          id: 'acme-memory',
          consumes: "{ token: 'memory', range: '^1.0.0' }",
          provides: "{ token: 'acmeNotes', version: '1.0.0' }",
          apply: 'return { acmeNotes: {} };',
        },
        { id: 'acme-reader', consumes: "{ token: 'acmeNotes', range: '^1.0.0' }" },
      );
      for (const id of ['acme-memory', 'acme-reader']) {
        expect(seen.row(id)).toContain('〔啟動時判不了〕');
      }
      expect(seen.header).not.toContain(CLOSES);
      expect(seen.header).not.toContain('其餘照樣起來');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('組裝時才撞名：會攔工具的列標擋對話，對話開不起來', async () => {
      const seen = await observe({
        id: 'acme-gate',
        consumes: "{ token: 'tools', range: '^2.0.0' }",
        apply: RESERVED,
        hooks: true,
      });
      expect(seen.row('acme-gate')).toContain('〔擋對話〕');
      expect(seen.opened).toBe('開不起來');
    }, 120_000);

    it('組裝時才撞名：不攔工具的列訊息照舊，對話開得起來', async () => {
      const seen = await observe({
        id: 'acme-plain',
        consumes: "{ token: 'tools', range: '^2.0.0' }",
        apply: RESERVED,
      });
      expect(seen.header).toContain('1 列沒有掛上，其餘照樣起來：');
      expect(seen.row('acme-plain')).not.toContain('〔');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('會攔工具、缺的服務只有對話行程有：判不了，不說擋', async () => {
      const seen = await observe({
        id: 'acme-gate-memory',
        consumes: "{ token: 'memory', range: '^1.0.0' }",
        hooks: true,
      });
      expect(seen.row('acme-gate-memory')).toContain('〔啟動時判不了〕');
      expect(seen.header).not.toContain(CLOSES);
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it.each([
      [
        '缺的服務有一個沒人提供',
        "{ token: 'memory', range: '^1.0.0' }, { token: 'nope', range: '*' }",
      ],
      ['宿主服務版本不合', "{ token: 'memory', range: '^9.0.0' }"],
    ])(
      '%s：標擋對話，對話開不起來',
      async (_what, consumes) => {
        const seen = await observe({ id: 'acme-miss', consumes });
        expect(seen.row('acme-miss')).toContain('〔擋對話〕');
        expect(seen.opened).toBe('開不起來');
      },
      120_000,
    );

    it('不攔工具的列只是工具名撞到別列：它與要它服務的列都判不了，對話開得起來', async () => {
      const seen = await observe(
        {
          id: 'acme-ask',
          consumes: "{ token: 'tools', range: '*' }",
          provides: "{ token: 'acmeAsk', version: '1.0.0' }",
          apply: `${RESERVED.replace('write_file', 'ask_user_question')} return { acmeAsk: {} };`,
        },
        { id: 'acme-asker', consumes: "{ token: 'acmeAsk', range: '^1.0.0' }" },
      );
      expect(seen.row('acme-ask')).toContain('〔啟動時判不了〕');
      expect(seen.row('acme-asker')).toContain('〔啟動時判不了〕');
      expect(seen.header).not.toContain(CLOSES);
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('送進內核之前就判掉的列（提供宿主的服務）：訊息照舊，對話開得起來', async () => {
      const seen = await observe({
        id: 'acme-tools',
        provides: "{ token: 'tools', version: '2.0.0' }",
        apply: 'return { tools: {} };',
      });
      expect(seen.header).toContain('其餘照樣起來');
      expect(seen.row('acme-tools')).not.toContain('〔');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('composition: false：apply 拋錯的訊息照舊，對話開得起來', async () => {
      const seen = await observeWith(
        { composition: false },
        { id: 'acme-throws', apply: "throw new Error('ACME 壞了');" },
      );
      expect(seen.header).toContain('1 列沒有掛上，其餘照樣起來：');
      expect(seen.row('acme-throws')).not.toContain('〔');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('對話開不起來時，對話行程印的那一段也不說其餘照樣起來', async () => {
      const seen = await observe(
        { id: 'acme-throws', apply: "throw new Error('ACME 壞了');" },
        { id: 'acme-manifest', consumes: "{ token: 'tools', range: 'x y' }" },
      );
      expect(seen.opened).toBe('開不起來');
      expect(seen.all()).toContain('列沒有掛上');
      expect(seen.all()).not.toContain('其餘照樣起來');
    }, 120_000);

    it('會攔工具的列工具名撞到別列：標擋對話，對話開不起來', async () => {
      const seen = await observe({
        id: 'acme-ask-gate',
        consumes: "{ token: 'tools', range: '*' }",
        apply: RESERVED.replace('write_file', 'ask_user_question'),
        hooks: true,
      });
      expect(seen.row('acme-ask-gate')).toContain('〔擋對話〕');
      expect(seen.opened).toBe('開不起來');
    }, 120_000);

    it.each([
      [
        '選配 memory 沒拿到就拋',
        {
          consumes: "{ token: 'memory', range: '^1.0.0', optional: true }",
          apply: "if (handles.memory === undefined) throw new Error('沒有 memory');",
        },
      ],
      [
        '必要的 memory 加版本不合的選配依賴',
        {
          consumes:
            "{ token: 'memory', range: '^1.0.0' }, { token: 'fs', range: '^1.0.0', optional: true }",
        },
      ],
    ])(
      '%s：判不了，對話開得起來',
      async (_what, plugin) => {
        const seen = await observe({ id: 'acme-maybe', ...plugin });
        expect(seen.row('acme-maybe')).toContain('〔啟動時判不了〕');
        expect(seen.header).not.toContain(CLOSES);
        expect(seen.opened).toBe('答了。');
      },
      120_000,
    );

    it('清單沒掛落盤而要 sessionDurability：標擋對話，對話開不起來', async () => {
      const seen = await observeWith(
        { extraRows: '- id: session-persistence\n  disabled: true\n' },
        { id: 'acme-durable', consumes: "{ token: 'sessionDurability', range: '*' }" },
      );
      expect(seen.row('acme-durable')).toContain('〔擋對話〕');
      expect(seen.opened).toBe('開不起來');
    }, 120_000);
  },
);
