import { contractOf, validateManifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import * as plugin from './index.js';

const signal = new AbortController().signal;
const handles = { log: { info: () => undefined } };

describe('manifest', () => {
  it('通過驗證、contract 是 v2、只提供標記服務 modelUsage、設定 schema 就是 manifest.config', () => {
    expect(contractOf(validateManifest(plugin.manifest, 'model-usage'))).toBe('v2');
    expect(plugin.manifest.id).toBe('model-usage');
    expect(plugin.manifest.provides.map((provide) => provide.token)).toEqual(['modelUsage']);
    expect(plugin.manifest.consumes).toEqual([]);
    expect(plugin.manifest.config).toBe(plugin.Config);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in plugin).toBe(false);
  });
});

describe('apply', () => {
  it('交出標記服務 modelUsage（宿主不讀它，讓一致性套件量得到 unload）', async () => {
    expect(await plugin.apply(handles, plugin.Config.parse({}), signal)).toEqual({
      modelUsage: { id: 'model-usage' },
    });
  });

  it('沒有設定欄位：任何欄位都拒收', () => {
    expect(plugin.Config.parse({})).toEqual({});
    expect(() => plugin.Config.parse({ anything: 1 })).toThrow(/anything/);
  });
});
