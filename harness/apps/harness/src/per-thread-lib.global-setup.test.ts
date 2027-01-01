import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import setup from './per-thread-lib.global-setup.js';

const fake = vi.hoisted(() => ({ build: vi.fn() }));

vi.mock('../../../scripts/build-lib.js', () => ({ buildLib: fake.build }));

const PER_THREAD = '/repo/harness/apps/harness/src/per-thread.integration.front.test.ts';
const OTHERS = [
  '/repo/harness/apps/harness/src/serve-composition.integration.test.ts',
  '/repo/harness/apps/harness/src/per-thread-mcp-report.test.ts',
];

/** 開跑一輪；回傳 watch 模式重跑時 vitest 會呼叫的那一支。 */
function run(testFiles: readonly string[]): (testFiles: readonly string[]) => void {
  let rerun: ((specifications: { moduleId: string }[]) => void) | undefined;
  setup({
    vitest: { state: { getPaths: () => [...testFiles] } },
    onTestsRerun: (listener: typeof rerun) => {
      rerun = listener;
    },
  } as unknown as TestProject);
  return (files) => rerun!(files.map((moduleId) => ({ moduleId })));
}

beforeEach(() => {
  fake.build.mockReset();
  vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/bin/nexus-supervisor');
  return () => {
    vi.unstubAllEnvs();
  };
});

describe('per-thread 整合測試開跑前編 lib', () => {
  it.each(['vitest.config.ts', 'vitest.native.config.ts'])('%s 掛著它', async (config) => {
    const path = fileURLToPath(new URL(`../${config}`, import.meta.url));
    const loaded = (await import(/* @vite-ignore */ path)) as {
      default: { test?: { globalSetup?: string[] } };
    };
    expect(loaded.default.test?.globalSetup).toEqual(['./src/per-thread-lib.global-setup.ts']);
  });

  it('選到 per-thread 整合測試就編一次', () => {
    run([...OTHERS, PER_THREAD]);
    expect(fake.build).toHaveBeenCalledOnce();
  });

  it('沒選到、或沒設 NEXUS_SUPERVISOR_BIN 時不編', () => {
    run(OTHERS);
    vi.stubEnv('NEXUS_SUPERVISOR_BIN', undefined);
    run([PER_THREAD])([PER_THREAD]);
    expect(fake.build).not.toHaveBeenCalled();
  });

  it('watch 重跑照那一次選到的檔再判一次', () => {
    const rerun = run(OTHERS);
    rerun(OTHERS);
    expect(fake.build).not.toHaveBeenCalled();
    rerun([PER_THREAD]);
    rerun([PER_THREAD]);
    expect(fake.build).toHaveBeenCalledTimes(2);
  });

  it('第一次編失敗，之後 watch 重跑照樣再編', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    let rerun: ((specifications: { moduleId: string }[]) => void) | undefined;
    const project = {
      vitest: { state: { getPaths: () => [PER_THREAD] } },
      onTestsRerun: (listener: typeof rerun) => {
        rerun = listener;
      },
    } as unknown as TestProject;
    expect(() => setup(project)).toThrow(failure);
    expect(() => rerun?.([{ moduleId: PER_THREAD }])).toThrow(failure);
    expect(fake.build).toHaveBeenCalledTimes(2);
  });
});
