import { contractOf, validateManifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import * as plugin from './index.js';

const signal = new AbortController().signal;
const handles = { log: { info: () => undefined } };

describe('manifest', () => {
  it('通過驗證、contract 是 v2、提供 summarization、設定 schema 就是 manifest.config', () => {
    expect(contractOf(validateManifest(plugin.manifest, 'summarization'))).toBe('v2');
    expect(plugin.manifest.id).toBe('summarization');
    expect(plugin.manifest.provides.map((provide) => provide.token)).toEqual(['summarization']);
    expect(plugin.manifest.consumes).toEqual([]);
    expect(plugin.manifest.config).toBe(plugin.Config);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in plugin).toBe(false);
  });
});

describe('apply', () => {
  it('把驗過的設定提供成 summarization 服務：patch 寫的門檻照樣帶出去', async () => {
    const config = plugin.Config.parse({
      trigger: [{ type: 'messages', value: 3 }],
      retainTokens: 1,
    });
    const provided = await plugin.apply(handles, config, signal);
    expect(provided).toEqual({
      summarization: expect.objectContaining({
        trigger: [{ type: 'messages', value: 3 }],
        retainTokens: 1,
      }),
    });
  });

  it('不寫設定就用出廠值（有非空的 trigger）', async () => {
    const provided = (await plugin.apply(handles, plugin.Config.parse({}), signal)) as {
      summarization: { trigger: readonly unknown[] };
    };
    expect(provided.summarization.trigger.length).toBeGreaterThan(0);
  });

  it('空的 trigger 在 apply 就拋', async () => {
    const config = plugin.Config.parse({ trigger: [] });
    await expect(
      Promise.resolve().then(() => plugin.apply(handles, config, signal)),
    ).rejects.toThrow(/trigger/);
  });

  it('未知欄位拒收', () => {
    expect(() => plugin.Config.parse({ triggerz: [] })).toThrow(/triggerz/);
  });
});
