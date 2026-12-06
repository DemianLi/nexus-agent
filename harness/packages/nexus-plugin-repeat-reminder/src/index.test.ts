import { contractOf, validateManifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import * as plugin from './index.js';

const signal = new AbortController().signal;
const handles = { log: { info: () => undefined } };

describe('manifest', () => {
  it('通過驗證、contract 是 v2、提供 repeatReminder、設定 schema 就是 manifest.config', () => {
    expect(contractOf(validateManifest(plugin.manifest, 'repeat-reminder'))).toBe('v2');
    expect(plugin.manifest.id).toBe('repeat-reminder');
    expect(plugin.manifest.provides.map((provide) => provide.token)).toEqual(['repeatReminder']);
    expect(plugin.manifest.consumes).toEqual([]);
    expect(plugin.manifest.config).toBe(plugin.Config);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in plugin).toBe(false);
  });
});

describe('apply', () => {
  it('把驗過、升冪排序的設定提供成 repeatReminder 服務', async () => {
    const config = plugin.Config.parse({ thresholds: [5, 2] });
    const provided = await plugin.apply(handles, config, signal);
    expect(provided).toEqual({
      repeatReminder: expect.objectContaining({ thresholds: [2, 5] }),
    });
  });

  it('不寫設定就是出廠門檻 3、5、8', async () => {
    const provided = await plugin.apply(handles, plugin.Config.parse({}), signal);
    expect(provided).toEqual({
      repeatReminder: expect.objectContaining({ thresholds: [3, 5, 8] }),
    });
  });

  it('壞值在 apply 就拋（空陣列、小於 2 的門檻）', async () => {
    await expect(
      Promise.resolve().then(() =>
        plugin.apply(handles, plugin.Config.parse({ thresholds: [] }), signal),
      ),
    ).rejects.toThrow(/thresholds/);
    await expect(
      Promise.resolve().then(() =>
        plugin.apply(handles, plugin.Config.parse({ thresholds: [1] }), signal),
      ),
    ).rejects.toThrow(/thresholds|門檻/);
  });

  it('未知欄位拒收', () => {
    expect(() => plugin.Config.parse({ thresholdz: [3] })).toThrow(/thresholdz/);
  });
});
