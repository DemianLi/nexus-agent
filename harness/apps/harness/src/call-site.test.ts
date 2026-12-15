import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manifest as echoManifest } from '@nexus/plugin-echo';
import { describe, expect, it } from 'vitest';

import { callerSite, relativeSite } from './call-site.js';
import { KernelLeaf } from './kernel-leaf.js';
import type { LeafReportBody, RowScope } from './kernel-leaf.js';
import { kernelRowOf } from './kernel-tree.js';
import { manifest as v2Manifest } from './kernel-v2.fixture.js';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

function expectRelative(site: string | undefined, pattern: RegExp): void {
  expect(site).toMatch(pattern);
  expect(site?.startsWith('/')).toBe(false);
  expect(site).not.toContain(homedir());
  expect(site).not.toContain(repoRoot);
  expect(site).not.toContain('file:');
}

describe('TS 呼叫位置（設計第 6 節 A7）', () => {
  it('期望樹的列帶插件宣告 manifest 的位置：套件名加套件內相對路徑加行號', () => {
    expectRelative(
      kernelRowOf(v2Manifest, {}, 'v2-fixture').site,
      /^@nexus\/harness\/src\/kernel-v2\.fixture\.ts:\d+$/,
    );
    expectRelative(
      kernelRowOf(echoManifest, {}, echoManifest.id).site,
      /^@nexus\/plugin-echo\/(src|lib)\/[\w./-]+\.(ts|js):\d+$/,
    );
  });

  it('不是經 defineManifestV2 宣告的 manifest 沒有位置，列上就不帶', () => {
    const plain = { ...v2Manifest };
    expect('site' in kernelRowOf(plain, {}, 'plain')).toBe(false);
  });

  it('葉子回報帶這一列登記 effect 的位置，掛上、收掉都帶；路徑是套件內相對路徑', async () => {
    const reports: LeafReportBody[] = [];
    const leaf = new KernelLeaf({
      plugins: {
        p: {
          config: { parse: (raw: unknown) => raw },
          apply: (handles: never) => {
            (handles as { things: { hold(): void } }).things.hold();
          },
        },
      },
      handles: {
        log: () => ({ info: () => undefined }),
        things: (scope: RowScope) => ({
          hold: () => {
            scope.defer(() => undefined);
          },
        }),
      },
      report: async (body) => {
        reports.push(body);
      },
      log: () => undefined,
    });
    leaf.apply({ row: 0, era: 1, seq: 1, plugin: 'p', config: {}, handles: ['things'] });
    await expect.poll(() => reports.length).toBe(1);
    leaf.dispose({ row: 0, era: 1, seq: 2 });
    await expect.poll(() => reports.length).toBe(2);
    for (const report of reports) {
      expect(report.sites).toHaveLength(1);
      expectRelative(report.sites?.[0], /^@nexus\/harness\/src\/call-site\.test\.ts:\d+$/);
    }
  });

  it('沒登記 effect 的列，回報不帶 sites', async () => {
    const reports: LeafReportBody[] = [];
    const leaf = new KernelLeaf({
      plugins: { p: { config: { parse: (raw: unknown) => raw }, apply: () => undefined } },
      handles: { log: () => ({ info: () => undefined }) },
      report: async (body) => {
        reports.push(body);
      },
      log: () => undefined,
    });
    leaf.apply({ row: 0, era: 1, seq: 1, plugin: 'p', config: {}, handles: [] });
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0]).toEqual({ row: 0, era: 1, seq: 1, outcome: 'applied' });
  });

  it('往上找不到 package.json 只留檔名；package.json 沒有 name 或讀不成 JSON 時用資料夾名', () => {
    expect(relativeSite('    at f (/nexus-4155-no-such-dir/deep/x.ts:7:1)')).toBe('x.ts:7');
    const root = mkdtempSync(join(tmpdir(), 'call-site-'));
    const unnamed = join(root, 'unnamed');
    const broken = join(root, 'broken');
    for (const dir of [unnamed, broken]) mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(unnamed, 'package.json'), '{}');
    writeFileSync(join(broken, 'package.json'), '{');
    expect(relativeSite(`    at f (${join(unnamed, 'src', 'a.ts')}:3:1)`)).toBe(
      'unnamed/src/a.ts:3',
    );
    expect(relativeSite(`    at f (${join(broken, 'src', 'b.ts')}:4:1)`)).toBe('broken/src/b.ts:4');
  });

  it('stack 裡跳過葉子 SDK 自己的檔與 node 內建；找不到檔案位置回 undefined', () => {
    const own = fileURLToPath(new URL('./call-site.ts', import.meta.url));
    const mine = fileURLToPath(import.meta.url);
    const stack = [
      'Error',
      `    at callerSite (${own}:70:3)`,
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
      `    at plugin (${mine}:12:7)`,
    ].join('\n');
    expect(callerSite(stack)).toBe('@nexus/harness/src/call-site.test.ts:12');
    expect(callerSite('Error\n    at <anonymous>')).toBeUndefined();
    expect(relativeSite('    at async Promise.all (index 0)')).toBeUndefined();
    expect(relativeSite(`    at ${new URL(import.meta.url).href}:3:1`)).toBe(
      '@nexus/harness/src/call-site.test.ts:3',
    );
  });
});
