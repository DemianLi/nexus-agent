/** 組合模式的啟動警告：前台的樹上哪幾列掉了要說「所有對話可能打不開」。真的開對話見 `per-thread.integration.startup-warning.test.ts`。 */

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { loadPluginConfig, SESSION_PERSISTENCE_ENTRY_NAME } from './plugin-config.js';
import { kernelRowsToSend } from './plugin-host.js';
import type { TreeRowInput } from './plugin-host.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';
import { startupWarning } from './startup-audit.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose();
});

const PERSISTENCE = `- id: session-persistence\n  name: '${SESSION_PERSISTENCE_ENTRY_NAME}'\n`;

/** 前台讀一次清單，回警告的標頭與每一列標了什麼。 */
async function warn(rows: readonly ServiceRow[], composition = true, shippedRows = '[]\n') {
  const dir = temps.tempDir('nexus-startup-warning-', { mode: 0o700 });
  const shipped = join(dir, 'cordis.yml');
  const patch = join(dir, 'rows.patch.yml');
  writeFileSync(shipped, shippedRows, { mode: 0o600 });
  writeFileSync(patch, serviceRowsPatch(dir, rows), { mode: 0o600 });
  chmodSync(shipped, 0o600);
  const root = createCordisRoot();
  roots.push(root);
  const loaded = await loadPluginConfig(
    { shipped, overlays: [patch], warn: () => undefined },
    { tree: root.tree },
  );
  const [header, ...lines] = startupWarning(loaded, [], [], composition);
  const marks = Object.fromEntries(
    lines.map((line) => {
      const [, id = '', mark = ''] = /^ {2}([^（]+)（[^）]*）(〔[^〕]*〕)?/u.exec(line) ?? [];
      return [id, mark];
    }),
  );
  return { header, marks, lines };
}

const MAY = '〔可能擋對話〕';
const CLOSES = '〔擋對話〕';
const host = (token: string, range: string) => ({ token, range });

describe('組合模式的啟動警告', () => {
  it.each<[string, readonly ServiceRow[], Record<string, string>]>([
    ['宿主服務版本不合', [{ id: 'a', needs: [host('fs', '^1.0.0')] }], { a: MAY }],
    [
      '只有對話行程才有的服務，與靠它的列',
      [
        { id: 'a', needs: ['memory'], provides: ['a.svc'] },
        { id: 'b', needs: ['a.svc'] },
      ],
      { a: MAY, b: MAY },
    ],
    [
      '必要依賴繞成一圈',
      [
        { id: 'a', provides: ['a.svc'], needs: ['b.svc'] },
        { id: 'b', provides: ['b.svc'], needs: ['a.svc'] },
      ],
      { a: MAY, b: MAY },
    ],
    [
      '跟別的插件版本不合',
      [
        { id: 'a', provides: ['a.svc'] },
        { id: 'b', needs: [host('a.svc', '^2.0.0')] },
      ],
      { b: MAY },
    ],
    ['缺服務，宿主服務的版本也不合', [{ id: 'a', needs: ['x', host('fs', '^1.0.0')] }], { a: MAY }],
    ['缺的有一個只有對話行程才有', [{ id: 'a', needs: ['x', 'memory'] }], { a: MAY }],
  ])('%s：說可能打不開，指名那幾列', async (_, rows, marks) => {
    const seen = await warn(rows);
    expect(seen.marks).toEqual(marks);
    expect(seen.header).toBe(
      `警告：${String(Object.keys(marks).length)} 列沒有掛上，所有對話可能打不開，結果以對話行程的日誌為準：`,
    );
  });

  it.each<[string, readonly ServiceRow[], readonly string[]]>([
    [
      '沒有人提供（隔一層的、自己提供自己要的也算）',
      [
        // 靠它的排在前面：往外推要推到不再變。
        { id: 'b', needs: ['a.svc'] },
        { id: 'a', needs: ['x'], provides: ['a.svc'] },
        { id: 'self', needs: ['s.svc'], provides: ['s.svc'] },
      ],
      ['a', 'b', 'self'],
    ],
    [
      '提供者停用了',
      [
        { id: 'a', provides: ['a.svc'], disabled: true },
        { id: 'b', needs: ['a.svc'] },
      ],
      ['b'],
    ],
    [
      '提供者設定寫錯',
      [
        { id: 'a', provides: ['a.svc'], config: '{ typo: 1 }' },
        { id: 'b', needs: ['a.svc'] },
      ],
      ['a', 'b'],
    ],
    ['清單沒掛落盤而要 sessionDurability', [{ id: 'a', needs: ['sessionDurability'] }], ['a']],
    [
      '模型供應端不送內核：它與靠它的列',
      [
        { id: 'a', provides: ['model.provider'], needs: [host('fs', '^1.0.0')] },
        { id: 'b', needs: ['model.provider'] },
      ],
      ['a', 'b'],
    ],
    [
      '送之前就被拒收（提供宿主的服務），自己也掛不上',
      [{ id: 'a', provides: ['tools'], needs: [host('fs', '^1.0.0')] }],
      ['a'],
    ],
  ])('%s：只講那幾列，不說可能打不開，也不說照樣起來', async (_, rows, ids) => {
    const seen = await warn(rows);
    expect(seen.marks).toEqual(Object.fromEntries(ids.map((id) => [id, ''])));
    expect(seen.header).toBe(`警告：${String(ids.length)} 列沒有掛上：`);
  });

  it.each([
    ['掛著落盤：送之前就被拒收，不標', PERSISTENCE, ''],
    ['沒掛落盤：照樣送進去，說可能', '[]\n', MAY],
  ])('插件自己提供 sessionDurability、又掛不上，%s', async (_, shipped, mark) => {
    const rows = [{ id: 'a', provides: ['sessionDurability'], needs: [host('fs', '^1.0.0')] }];
    const seen = await warn(rows, true, shipped);
    expect(seen.marks['a']).toBe(mark);
  });

  it('會攔工具的列：標擋對話，標頭講明那裡也沒掛上就打不開', async () => {
    const rows: readonly ServiceRow[] = [{ id: 'a', needs: ['x'], restricts: true }];
    const seen = await warn(rows);
    expect(seen.marks).toEqual({ a: CLOSES });
    expect(seen.header).toBe(
      '警告：1 列沒有掛上，所有對話可能打不開，結果以對話行程的日誌為準；標〔擋對話〕的列在那裡也沒掛上，就一條都打不開：',
    );
  });

  it('非組合模式：一般的列整段照舊；會攔工具的列照樣說擋對話', async () => {
    const plain = await warn([{ id: 'a', needs: [host('fs', '^1.0.0')] }], false);
    expect(plain.header).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(plain.marks).toEqual({ a: '' });
    const gate = await warn([{ id: 'a', needs: ['x'], restricts: true }], false);
    expect(gate.header).toBe(
      '警告：1 列沒有掛上。在修好或停用標〔擋對話〕的列之前，所有對話都打不開：',
    );
    expect(gate.marks).toEqual({ a: CLOSES });
  });
});

it('kernelRowsToSend：同一個插件的後一列不送，中間隔著別的插件提供同名服務也一樣', () => {
  const row = (id: string, plugin: string): TreeRowInput => ({
    id,
    module: `./${plugin}.mjs`,
    disabled: false,
    config: {},
    provides: ['s.svc'],
    contract: 'v2',
    manifest: {
      id: plugin,
      version: '1.0.0',
      owner: 't',
      contract: 'v2',
      consumes: [],
      provides: [{ token: 's.svc', version: '1.0.0' }],
      config: z.strictObject({}),
      reload: { code: 'restart', config: 'next-thread' },
      capabilities: [],
    },
  });
  const { sent, rejected } = kernelRowsToSend(
    [row('a1', 'a'), row('b', 'b'), row('a2', 'a')],
    true,
  );
  expect(sent.map(({ row: { id } }) => id)).toEqual(['a1', 'b']);
  expect([...rejected]).toEqual([['a2', 'a2：服務 s.svc 已經由 a1 提供']]);
});
