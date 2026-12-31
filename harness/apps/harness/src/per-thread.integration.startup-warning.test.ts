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
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-warning-')));
  temps.trackTemp(dir);
  await mkdir(join(dir, 'workspace'), { recursive: true });
  const rows = ['- insert:'];
  for (const plugin of plugins) {
    const file = join(dir, `${plugin.id}.mjs`);
    await writeFile(file, source(plugin), { mode: 0o600 });
    rows.push(`    - id: ${plugin.id}`, `      name: '${file}'`);
  }
  const running = await start([{ content: '答了。' }], `${rows.join('\n')}\n`, undefined, [], {
    dir,
    composition: true,
    serveArgs: ['--workspace', join(dir, 'workspace')],
  });
  const client = await clientOf(await running.loginUrl(1));
  const lines = running.log().split('\n');
  const header = lines.find((line) => line.includes('列沒有掛上')) ?? '';
  const row = (id: string) => lines.find((line) => line.includes(`  ${id}（`)) ?? '';
  const opened = await turn(client, 'thread-1', '你好').then(
    (state) => replies(state).join(),
    () => '開不起來',
  );
  return { header, row, opened };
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
  },
);
