import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createCliPairLinks } from './cli-composition.js';
import { compositionBinary } from './serve-composition.js';
import { runServe } from './serve-run.js';

describe('compositionBinary', () => {
  const supervisorBinary = join('/opt', 'nexus', 'native', 'nexus-supervisor');

  it('環境變數有值就用它，不看設定列', () => {
    expect(
      compositionBinary(
        { mode: 'composition', supervisorBinary },
        { NEXUS_COMPOSITION_BIN: '/elsewhere/nexus-composition' },
      ),
    ).toBe('/elsewhere/nexus-composition');
  });

  it('環境變數沒設或是空字串：取設定列監督行程旁邊的 nexus-composition', () => {
    const sibling = join('/opt', 'nexus', 'native', 'nexus-composition');
    expect(compositionBinary({ mode: 'composition', supervisorBinary }, {})).toBe(sibling);
    expect(
      compositionBinary({ mode: 'composition', supervisorBinary }, { NEXUS_COMPOSITION_BIN: '' }),
    ).toBe(sibling);
  });

  it('兩者都沒有：回 undefined', () => {
    expect(compositionBinary({ mode: 'composition' }, {})).toBeUndefined();
  });
});

describe('runServe 的模式', () => {
  it('composition 跟 front 或 conversation 一起給就拋', async () => {
    const composition = { hostBridge: {} as never };
    await expect(runServe({ argv: [], composition, front: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
    await expect(runServe({ argv: [], composition, conversation: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
  });
});

describe('createCliPairLinks', () => {
  it('要日誌才建日誌那一條，MCP 那一條一律建', () => {
    const without = createCliPairLinks(false);
    expect(without.sessionLog).toBeUndefined();
    expect(without.mcp).toBeDefined();
    expect(createCliPairLinks(true).sessionLog).toBeDefined();
  });
});
