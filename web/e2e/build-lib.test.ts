// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import startupConfig from '../vitest.e2e-startup.config';
import e2eConfig from '../vitest.e2e.config';
import setup from './build-lib.global-setup';

const fake = vi.hoisted(() => ({ build: vi.fn() }));

vi.mock('../../harness/scripts/build-lib', () => ({ buildLib: fake.build }));

beforeEach(() => {
  fake.build.mockReset();
});

describe('e2e 開跑前編 lib', () => {
  it.each([
    ['vitest.e2e.config.ts', e2eConfig],
    ['vitest.e2e-startup.config.ts', startupConfig],
  ])('%s 掛著它', (_name, config) => {
    expect(config.test?.globalSetup).toEqual(['e2e/build-lib.global-setup.ts']);
  });

  it('整輪開始就編一次', () => {
    setup();
    expect(fake.build).toHaveBeenCalledOnce();
  });

  it('編失敗就往外拋', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    expect(() => setup()).toThrow(failure);
  });
});
