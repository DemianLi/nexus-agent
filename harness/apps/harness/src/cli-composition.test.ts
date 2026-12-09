import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    expect(() => resolveCompositionBinary({ [COMPOSITION_BIN_ENV]: '' })).toThrow(
      new RegExp(`${COMPOSITION_BIN_ENV}[\\s\\S]*監督行程`),
    );
  });
});

describe('起不來的一對', () => {
  it('找不到組合執行檔：先拋，不建暫存目錄', async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'));
    const root = createLeafRoot({});
    await expect(
      startCliPair({
        tree: root.tree,
        threadId: 'cli',
        env: { [COMPOSITION_BIN_ENV]: '' },
        log: () => undefined,
        exit: () => undefined,
      }),
    ).rejects.toThrow(COMPOSITION_BIN_ENV);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'))).toEqual(before);
  });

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
    ).rejects.toThrow(/組合行程在組合行程的 hello之前結束了：spawn .*ENOENT/);
    await root.dispose();
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'))).toEqual(before);
  });

  it('組合行程起了卻不送 hello：超過等待上限就拋，指名等的是什麼，不留暫存目錄', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nxc-fake-'));
    const fake = join(dir, 'silent-composition');
    writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(fake, 0o700);
    const before = readdirSync(tmpdir()).filter(
      (name) => name.startsWith('nxc-') && !name.startsWith('nxc-fake-'),
    );
    const root = createLeafRoot({});
    try {
      await expect(
        startCliPair({
          tree: root.tree,
          threadId: 'cli',
          env: {},
          log: () => undefined,
          exit: () => undefined,
          binary: fake,
          startupMs: 300,
          stopMs: 200,
        }),
      ).rejects.toThrow(/等不到組合行程的 hello/);
      expect(
        readdirSync(tmpdir()).filter(
          (name) => name.startsWith('nxc-') && !name.startsWith('nxc-fake-'),
        ),
      ).toEqual(before);
    } finally {
      await root.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
