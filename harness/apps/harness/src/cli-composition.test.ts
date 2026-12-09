import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import { COMPOSITION_BIN_ENV, resolveCompositionBinary, startCliPair } from './cli-composition.js';
import { parseCliArgs } from './cli.js';
import { createLeafRoot } from './leaf-root.js';

describe('CLI 的 --composition 旗標', () => {
  it('給了就是組合模式，沒給就沒有這一格（預設路徑不變）', () => {
    expect(parseCliArgs(['--composition', '你好']).composition).toBe(true);
    expect(parseCliArgs(['你好'])).not.toHaveProperty('composition');
  });
});

describe('找組合行程的執行檔', () => {
  it('環境變數有給就用它', () => {
    expect(resolveCompositionBinary({ [COMPOSITION_BIN_ENV]: '/opt/x/nexus-composition' })).toBe(
      '/opt/x/nexus-composition',
    );
  });

  it('環境變數是空字串當沒給：往監督行程旁邊找，找不到就指名兩條路', () => {
    // 這個 checkout 沒有建出貨產物，監督行程不在，所以第二條路必然找不到。
    expect(() => resolveCompositionBinary({ [COMPOSITION_BIN_ENV]: '' })).toThrow(
      new RegExp(`${COMPOSITION_BIN_ENV}[\\s\\S]*監督行程`),
    );
  });
});

describe('起不來的一對', () => {
  it('執行檔不存在：拋出原因，不留暫存目錄、不留行程', async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'));
    const root = createLeafRoot({});
    await expect(
      startCliPair({
        tree: root.tree,
        threadId: 'cli',
        env: {},
        log: () => undefined,
        exit: () => undefined,
        binary: '/不存在/nexus-composition',
      }),
    ).rejects.toThrow(/ENOENT/);
    await root.dispose();
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'))).toEqual(before);
  });
});
