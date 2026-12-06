import { contractOf, validateManifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import * as plugin from './index.js';

const signal = new AbortController().signal;
const handles = { log: { info: () => undefined } };

describe('manifest', () => {
  it('通過驗證、contract 是 v2、提供 toolResultPruning、設定 schema 就是 manifest.config', () => {
    expect(contractOf(validateManifest(plugin.manifest, 'tool-result-pruner'))).toBe('v2');
    expect(plugin.manifest.id).toBe('tool-result-pruner');
    expect(plugin.manifest.provides.map((provide) => provide.token)).toEqual(['toolResultPruning']);
    expect(plugin.manifest.consumes).toEqual([]);
    expect(plugin.manifest.config).toBe(plugin.Config);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in plugin).toBe(false);
  });
});

describe('apply', () => {
  it('把驗過的預算提供成 toolResultPruning 服務', async () => {
    const config = plugin.Config.parse({ thresholdChars: 2000, headChars: 500, tailChars: 100 });
    const provided = await plugin.apply(handles, config, signal);
    expect(provided).toEqual({
      toolResultPruning: { thresholdChars: 2000, headChars: 500, tailChars: 100 },
    });
  });

  it('不寫設定就是出廠預算', async () => {
    const provided = await plugin.apply(handles, plugin.Config.parse({}), signal);
    expect(provided).toEqual({
      toolResultPruning: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    });
  });

  it('預算不成立（頭加標記加尾超過門檻）在 apply 就拋', async () => {
    const config = plugin.Config.parse({ thresholdChars: 100, headChars: 90, tailChars: 90 });
    await expect(
      Promise.resolve().then(() => plugin.apply(handles, config, signal)),
    ).rejects.toThrow(/預算不成立/);
  });

  it('未知欄位拒收', () => {
    expect(() => plugin.Config.parse({ thresholdCharz: 1 })).toThrow(/thresholdCharz/);
  });
});
