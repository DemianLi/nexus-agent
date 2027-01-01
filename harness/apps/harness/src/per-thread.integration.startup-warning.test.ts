/**
 * per-thread 整合測試：組合模式下啟動警告說的（哪一列讓對話打不開），跟之後開對話的結果一致。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import type { ScriptedTurn } from './scripted-model.js';

const { start, clientOf, temps } = usePerThread();

const ZOD = import.meta.resolve('zod');
const LANGCHAIN_TOOLS = import.meta.resolve('@langchain/core/tools');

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
import { tool } from '${LANGCHAIN_TOOLS}';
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
  options: {
    readonly composition?: boolean;
    readonly extraRows?: string;
    readonly turns?: readonly ScriptedTurn[];
  },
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
    options.turns ?? [{ content: '答了。' }],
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
  const state = await turn(client, 'thread-1', '你好').catch(() => undefined);
  const opened = state === undefined ? '開不起來' : replies(state).join();
  // 對話行程在開對話之前印的那幾段也算進來。
  const all = () => running.log();
  const calls = (state?.entries ?? [])
    .filter((entry): entry is ToolEntry => entry.kind === 'tool')
    .map(({ name, status, text }) => ({ name, status, text }));
  return { header, row, opened, all, calls };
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
      // 對話行程也印一段，跟前台那段誰先到不一定：前台那段在登入網址之前就印了，看整份日誌。
      expect(seen.all()).not.toContain('〔擋對話〕');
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

    const ACME_MEMORY: Plugin = {
      id: 'acme-memory',
      consumes: "{ token: 'memory', range: '^1.0.0' }",
      provides: "{ token: 'acmeNotes', version: '1.0.0' }",
      apply: 'return { acmeNotes: {} };',
    };
    const reader = (id: string, from: string, provides?: string): Plugin => ({
      id,
      consumes: `{ token: '${from}', range: '^1.0.0', optional: true }`,
      apply: `if (handles.${from} === undefined) throw new Error('沒有 ${from}');${
        provides === undefined ? '' : ` return { ${provides}: {} };`
      }`,
      ...(provides !== undefined && { provides: `{ token: '${provides}', version: '1.0.0' }` }),
    });
    const COLLIDE = RESERVED.replace('write_file', 'ask_user_question');

    it.each<[string, readonly Plugin[]]>([
      ['選配的服務由判不了的列提供', [ACME_MEMORY, reader('acme-reader', 'acmeNotes')]],
      [
        '選配的服務隔兩層',
        [
          ACME_MEMORY,
          reader('acme-reader', 'acmeNotes', 'acmeIndex'),
          reader('acme-second', 'acmeIndex'),
        ],
      ],
      [
        '提供者排在後面，啟動時還沒掛上',
        [
          reader('acme-early', 'acmeLate'),
          {
            id: 'acme-late',
            provides: "{ token: 'acmeLate', version: '1.0.0' }",
            apply: 'return { acmeLate: {} };',
          },
        ],
      ],
      [
        '撞名的錯接住、包一層再拋',
        [
          {
            id: 'acme-wrap',
            consumes: "{ token: 'tools', range: '*' }",
            apply: `try { ${COLLIDE} } catch (error) { throw new Error('登記工具失敗', { cause: error }); }`,
          },
        ],
      ],
      [
        '撞名的錯接住、換一個全新的拋',
        [
          {
            id: 'acme-replace',
            consumes: "{ token: 'tools', range: '*' }",
            apply: `try { ${COLLIDE} } catch { throw new Error('登記工具失敗'); }`,
          },
        ],
      ],
      [
        'skill 來源不合格',
        [
          {
            id: 'acme-skill',
            consumes: "{ token: 'skillSources', range: '*' }",
            apply: "handles.skillSources.addSource('');",
          },
        ],
      ],
      [
        'preStep 名字是空的',
        [
          {
            id: 'acme-step',
            consumes: "{ token: 'agentLoop', range: '*' }",
            apply: "handles.agentLoop.preStep('', () => {});",
          },
        ],
      ],
    ])(
      '%s：不說擋，對話開得起來',
      async (_what, plugins) => {
        const seen = await observe(...plugins);
        expect(seen.header).toContain('列沒有掛上');
        expect(seen.header).not.toContain(CLOSES);
        expect(seen.header).not.toContain('其餘照樣起來');
        expect(seen.opened).toBe('答了。');
      },
      120_000,
    );

    it('判不了的列提供的服務版本不合：一定開不起來，標擋對話', async () => {
      const seen = await observe(ACME_MEMORY, {
        id: 'acme-newer',
        consumes: "{ token: 'acmeNotes', range: '^2.0.0' }",
      });
      expect(seen.row('acme-newer')).toContain('〔擋對話〕');
      expect(seen.opened).toBe('開不起來');
    }, 120_000);

    it('先登記成功一個、再撞名：第一個也不在', async () => {
      const call = async (rest: string) =>
        observeWith(
          {
            turns: [
              { content: '', toolCalls: [{ name: 'acme_ok', args: {} }] },
              { content: '答了。' },
            ],
          },
          {
            id: 'acme-two',
            consumes: "{ token: 'tools', range: '*' }",
            apply: `handles.tools.register(tool(() => 'RAN_acme_ok', { name: 'acme_ok', description: 'x', schema: empty })); ${rest}`,
          },
        );
      // 對照：只登記一個的話叫得到。
      expect((await call('')).calls).toEqual([
        { name: 'acme_ok', status: 'done', text: 'RAN_acme_ok' },
      ]);
      const collided = await call(COLLIDE);
      expect(collided.opened).toContain('答了。');
      expect(JSON.stringify(collided.calls)).not.toContain('RAN_acme_ok');
    }, 180_000);

    const SWALLOW = `try { ${COLLIDE} } catch {}`;

    it('會攔工具的列接住撞名、沒再拋：啟動指名它、標擋對話，對話開不起來', async () => {
      const seen = await observe({
        id: 'acme-swallow-gate',
        consumes: "{ token: 'tools', range: '*' }",
        apply: SWALLOW,
        hooks: true,
      });
      expect(seen.opened).toBe('開不起來');
      expect(seen.header).toContain(CLOSES);
      expect(seen.row('acme-swallow-gate')).toContain('〔擋對話〕');
      expect(seen.row('acme-swallow-gate')).toContain('ask_user_question');
      expect(seen.all()).not.toContain('其餘照樣起來');
    }, 120_000);

    it('不攔工具的列接住撞名、沒再拋：沒有警告，對話開得起來', async () => {
      const seen = await observe({
        id: 'acme-swallow',
        consumes: "{ token: 'tools', range: '*' }",
        apply: SWALLOW,
      });
      expect(seen.header).toBe('');
      expect(seen.opened).toBe('答了。');
    }, 120_000);

    it('composition: false：會攔工具的列接住撞名，沒有警告，對話開得起來', async () => {
      const seen = await observeWith(
        { composition: false },
        {
          id: 'acme-swallow-gate',
          consumes: "{ token: 'tools', range: '*' }",
          apply: SWALLOW,
          hooks: true,
        },
      );
      expect(seen.all()).not.toContain('列沒有掛上');
      expect(seen.opened).toBe('答了。');
    }, 120_000);
  },
);
