import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COMPOSITION_BIN_ENV,
  mcpGroupsToKill,
  resolveCompositionBinary,
  startCliPair,
} from './cli-composition.js';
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

/** 起了就睡、不送任何框的組合行程替身。 */
function silentComposition(dir: string): string {
  const path = join(dir, 'silent-composition');
  writeFileSync(path, '#!/bin/sh\nexec sleep 30\n');
  chmodSync(path, 0o700);
  return path;
}

/**
 * 把這個行程的 `TMPDIR` 換成一條測試自己的，回傳「產品在裡面留著哪些暫存目錄」的讀法。系統暫存根是跟別的測試檔共用的，
 * 那裡的清單隨時會變，不能拿來比。根的名字取短：unix socket 的路徑放在它底下兩層，上限很緊。
 */
function ownTmp(): () => string[] {
  const root = mkdtempSync(join(tmpdir(), 'nxt-'));
  ownRoots.push(root);
  vi.stubEnv('TMPDIR', root);
  return () => readdirSync(root).filter((name) => name.startsWith('nxc-'));
}

const ownRoots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of ownRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('起不來的一對', () => {
  it('找不到組合執行檔：先拋，不建暫存目錄', async () => {
    const leftovers = ownTmp();
    const root = createLeafRoot({});
    await expect(
      startCliPair({
        tree: root.tree,
        threadId: 'cli',
        env: { [COMPOSITION_BIN_ENV]: '' },
        hostPlugins: [],
        log: () => undefined,
        exit: () => undefined,
      }),
    ).rejects.toThrow(COMPOSITION_BIN_ENV);
    expect(leftovers()).toEqual([]);
  });

  it('執行檔不存在：拋出原因，不留暫存目錄、不留行程', async () => {
    const leftovers = ownTmp();
    const root = createLeafRoot({});
    await expect(
      startCliPair({
        tree: root.tree,
        threadId: 'cli',
        env: {},
        hostPlugins: [],
        log: () => undefined,
        exit: () => undefined,
        binary: '/不存在/nexus-composition',
      }),
    ).rejects.toThrow(/找不到宿主：NEXUS_HOST_BIN 沒設/);
    await root.dispose();
    expect(leftovers()).toEqual([]);
  });

  it('宿主在送 hello 之前就結束了：拋出原因，不留暫存目錄', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nxc-fake-'));
    const fake = join(dir, 'dying-host');
    writeFileSync(fake, '#!/bin/sh\necho 宿主起不來 >&2\nexit 7\n');
    chmodSync(fake, 0o700);
    const silent = silentComposition(dir);
    const leftovers = ownTmp();
    const root = createLeafRoot({});
    try {
      await expect(
        startCliPair({
          tree: root.tree,
          threadId: 'cli',
          env: {},
          hostPlugins: [],
          log: () => undefined,
          exit: () => undefined,
          binary: silent,
          hostBinary: fake,
          stopMs: 200,
        }),
      ).rejects.toThrow(/宿主在宿主的 hello之前結束了：[\s\S]*宿主起不來/);
      expect(leftovers()).toEqual([]);
    } finally {
      await root.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('宿主起了卻不送 hello：超過等待上限就拋，指名等的是什麼，不留暫存目錄', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nxc-fake-'));
    const fake = join(dir, 'silent-host');
    writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(fake, 0o700);
    const leftovers = ownTmp();
    const root = createLeafRoot({});
    try {
      await expect(
        startCliPair({
          tree: root.tree,
          threadId: 'cli',
          env: {},
          hostPlugins: [],
          log: () => undefined,
          exit: () => undefined,
          binary: silentComposition(dir),
          hostBinary: fake,
          startupMs: 300,
          stopMs: 200,
        }),
      ).rejects.toThrow(/等不到宿主的 hello/);
      expect(leftovers()).toEqual([]);
    } finally {
      await root.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('強制收宿主時收哪幾組 MCP server（mcpGroupsToKill）', () => {
  const ps = ['  100     1', '  200   100', '  201   200', '  300   999', '    1     0'].join('\n');

  it('組長還在、父行程是宿主的組才收', () => {
    expect(mcpGroupsToKill('200\n', ps, 100)).toEqual([200]);
  });

  it('組長已經不在（收過屍、號碼可能被重用）不收', () => {
    expect(mcpGroupsToKill('250\n', ps, 100)).toEqual([]);
  });

  it('父行程不是宿主（號碼被別的行程拿去用）不收', () => {
    expect(mcpGroupsToKill('300\n201\n', ps, 100)).toEqual([]);
  });

  it('0、1、空行與不是數字的行不收', () => {
    expect(mcpGroupsToKill('0\n1\n\nabc\n200\n', ps, 0)).toEqual([]);
    expect(mcpGroupsToKill('0\n1\n\nabc\n200\n', ps, 100)).toEqual([200]);
  });
});
