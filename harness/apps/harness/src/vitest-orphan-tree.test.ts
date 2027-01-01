/**
 * vitest 主行程被 `SIGKILL` 時，測試自己起的中間行程要跟著走（[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）：
 * worker 一斷線就結束，測試的 `finally` 與 `afterEach` 不跑；中間行程活著就握著看守程式的管道，假 serve 收不掉；
 * 被刻意留下來的假執行檔也沒有別人收。
 */

import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  livingProcesses,
  survivorsAfterKillingVitest,
  type OrphanRun,
} from './orphan-tree.fixture.js';

const APP = fileURLToPath(new URL('../', import.meta.url));
const WORKSPACE_CHANGES = fileURLToPath(
  new URL('../../../packages/nexus-plugin-workspace-changes/', import.meta.url),
);

const runs = (tree: readonly { args: string }[], script: string): boolean =>
  tree.some(({ args }) => args.includes(script));

it('已經結束的行程不算活著：殭屍與正在被收的', () => {
  const ps = [
    '  7     1 Ss   node serve',
    '  8     7 Z    [node] <defunct>',
    '  9     7 X    [sh]',
    '',
  ];
  expect(livingProcesses(ps.join('\n'))).toEqual([{ pid: 7, ppid: 1, args: 'node serve' }]);
});

describe('殺掉 vitest 主行程，不留行程', () => {
  it.each<[string, Omit<OrphanRun, 'cwd'> & { readonly cwd?: string }]>([
    [
      'smokeInstalledServe 的中間行程還在載入',
      {
        file: 'src/verify-packed-install.test.ts',
        testName: 'SIGINT：serve 與孫',
        ready: (tree) => runs(tree, 'runner.mts'),
        intermediate: 'runner.mts',
      },
    ],
    [
      'smokeInstalledServe 的中間行程已經起好 serve',
      {
        file: 'src/verify-packed-install.test.ts',
        testName: 'SIGINT：serve 與孫',
        ready: (_tree, files) => files.includes('grandchild.pid'),
      },
    ],
    [
      '刪除中途停住的子行程',
      {
        file: 'src/thread-deletion-crash.test.ts',
        testName: '寫入方放手之前',
        ready: (tree) => runs(tree, 'thread-deletion-crash.fixture.ts'),
      },
    ],
    [
      '不理 SIGTERM 的子行程',
      {
        file: 'src/measure/switch-footprint-3980.test.ts',
        testName: '不理 SIGTERM 的子行程',
        ready: (tree) => runs(tree, "process.on('SIGTERM'"),
      },
    ],
    [
      '忽略 SIGTERM 的假 git（父行程已經 process.exit）',
      {
        cwd: WORKSPACE_CHANGES,
        file: 'src/git-host-exit.test.ts',
        testName: '對照：裸 spawn',
        ready: (tree) => tree.some(({ args }) => args.endsWith('/git add')),
      },
    ],
    [
      '忽略 SIGTERM 的假 rg（父行程已經 process.exit）',
      {
        file: 'src/ripgrep-host-exit.test.ts',
        testName: '對照：裸 spawn',
        ready: (tree) => tree.some(({ args }) => /nexus-rg-host-exit-[^/]*\/rg$/u.test(args)),
      },
    ],
  ])(
    '%s',
    async (_name, run) => {
      expect(await survivorsAfterKillingVitest({ cwd: APP, ...run })).toEqual([]);
    },
    120_000,
  );
});
