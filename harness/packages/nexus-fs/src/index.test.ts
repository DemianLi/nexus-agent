import { describe, expect, it } from 'vitest';

import {
  SHARED_WORKSPACE_SERVICE as CORE_SHARED_WORKSPACE_SERVICE,
  virtualPathOf as coreVirtualPathOf,
  hostPathOf as coreHostPathOf,
  WORKSPACE_CHANGES_SERVICE as CORE_WORKSPACE_CHANGES_SERVICE,
  WORKSPACE_ROOT_SERVICE as CORE_WORKSPACE_ROOT_SERVICE,
} from '@nexus/core';

import {
  FS_LOOKUP_CONTRACT_VERSION,
  fsToken,
  hostPathOf,
  SHARED_WORKSPACE_SERVICE,
  WORKSPACE_CHANGES_SERVICE,
  WORKSPACE_ROOT_SERVICE,
  virtualPathOf,
} from './index.js';

describe('@nexus/fs 的定義', () => {
  it('token 名是 fs，契約版本是 semver 常數', () => {
    expect(fsToken).toEqual({ name: 'fs', version: FS_LOOKUP_CONTRACT_VERSION });
    expect(FS_LOOKUP_CONTRACT_VERSION).toBe('2.2.0');
  });

  it('virtualPathOf 是 core 那一支的單向轉出：同一個函式、相對路徑以根為起點、.. 夾回根（#1469）', () => {
    expect(virtualPathOf).toBe(coreVirtualPathOf);
    expect(virtualPathOf('report.md')).toBe('/report.md');
    expect(virtualPathOf('a/../b.md')).toBe('/b.md');
    expect(virtualPathOf('../x.md')).toBe('/x.md');
  });

  it('SHARED_WORKSPACE_SERVICE 是 core 那一格的單向轉出（#2557）', () => {
    expect(SHARED_WORKSPACE_SERVICE).toBe(CORE_SHARED_WORKSPACE_SERVICE);
  });

  it('hostPathOf 與工作區的兩個服務名是 core 那幾格的單向轉出（#3554）', () => {
    expect(hostPathOf).toBe(coreHostPathOf);
    expect(WORKSPACE_ROOT_SERVICE).toBe(CORE_WORKSPACE_ROOT_SERVICE);
    expect(WORKSPACE_CHANGES_SERVICE).toBe(CORE_WORKSPACE_CHANGES_SERVICE);
  });
});
