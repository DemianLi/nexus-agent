import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const FIXTURE = fileURLToPath(new URL('./leaf-module-graph.fixture.ts', import.meta.url));
/** `@nexus/cordis*` 的裸名，以及它們在 `harness/vendor/` 的檔（相對匯入只看得到路徑）。 */
const CORDIS = /^@nexus\/cordis|\/harness\/vendor\//;

interface Recorded {
  readonly loaded: readonly string[];
  readonly outcomes: Readonly<Record<string, string>>;
}

const homes: string[] = [];

async function run(mode: 'leaf' | 'cordis'): Promise<Recorded> {
  const home = mkdtempSync(join(tmpdir(), 'nexus-leaf-graph-'));
  homes.push(home);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), FIXTURE, mode],
    {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEXUS_AGENT_HOME: join(home, 'harness-home'),
        ...(process.env.TSX_TSCONFIG_PATH !== undefined && {
          TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        }),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Recorded;
}

const cordisIn = (recorded: Recorded): readonly string[] =>
  recorded.loaded.filter((line) => line.split(' -> ').some((part) => CORDIS.test(part)));

describe('組合模式葉子的模組圖（#3622）', () => {
  let leaf: Recorded;

  beforeAll(async () => {
    leaf = await run('leaf');
  }, 120_000);

  afterAll(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('載入入口、掛上出貨清單的 v2 列、組出 agent 的整段，沒有載到任何 @nexus/cordis*', () => {
    expect(cordisIn(leaf)).toEqual([]);
  });

  it('量的是真的那一段：對話行程入口與插件都載到了，v2 的列都掛上', () => {
    const urls = leaf.loaded.join('\n');
    expect(urls).toContain('/conversation-process.ts');
    expect(urls).toContain('/nexus-plugin-mcp/');
    expect(urls).toContain('/nexus-plugin-system-prompt/');
    expect(leaf.outcomes).toMatchObject({ mcp: 'applied', memory: 'applied' });
    expect(Object.keys(leaf.outcomes).length).toBeGreaterThan(10);
    expect(Object.entries(leaf.outcomes).filter(([, outcome]) => outcome !== 'applied')).toEqual(
      [],
    );
  });

  it('記錄器抓得到：同一段之後再載 Cordis 根就看得見', async () => {
    expect(cordisIn(await run('cordis'))).not.toEqual([]);
  }, 120_000);
});
