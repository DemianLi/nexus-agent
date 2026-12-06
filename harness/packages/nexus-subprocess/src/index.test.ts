import * as core from '@nexus/core';
import { describe, expect, it } from 'vitest';

import * as subprocess from './index.js';

describe('@nexus/subprocess 轉出 @nexus/core 的兩支函式與一個服務名', () => {
  it('兩支函式與 core 是同一個參照（轉出，不是複製）', () => {
    expect(subprocess.scrubbedParentEnv).toBe(core.scrubbedParentEnv);
    expect(subprocess.trackHostExitChild).toBe(core.trackHostExitChild);
  });

  it('只轉出這三個', () => {
    expect(subprocess.GIT_STARTER_SERVICE).toBe(core.GIT_STARTER_SERVICE);
    expect(Object.keys(subprocess).sort()).toEqual([
      'GIT_STARTER_SERVICE',
      'scrubbedParentEnv',
      'trackHostExitChild',
    ]);
  });
});
