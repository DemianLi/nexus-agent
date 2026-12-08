import { MODEL_PROVIDER_SERVICE, SCRIPT_MODEL_ID } from '@nexus/model';
import type { ModelPort } from '@nexus/model';
import { describe, expect, it } from 'vitest';

import { apply, Config, manifest, scriptModelProvider } from './index.js';
import type { ScriptTurn } from './index.js';

/**
 * 這裡只驗插件自己：manifest、設定的 schema、`create` 把腳本交給宿主的建構函式。
 * 宿主那一側（`ScriptedChatModel` 照腳本回話、選擇列指到這一列）在 `harness/apps/harness` 的 `model-port.test.ts` 與 `model-provider.test.ts`。
 */
const port = {} as ModelPort;

describe('manifest', () => {
  it('是 v2、id 是 cli-script，只提供 model.provider', () => {
    expect(manifest.id).toBe(SCRIPT_MODEL_ID);
    expect(manifest.contract).toBe('v2');
    expect(manifest.provides.map((provide) => provide.token)).toEqual([
      MODEL_PROVIDER_SERVICE.name,
    ]);
    expect(manifest.config).toBe(Config);
  });
});

describe('設定', () => {
  it('收 content、toolCalls、usage、error、tokenDelayMs', () => {
    const turns = [
      { content: '', toolCalls: [{ name: 'echo', args: { message: '嗨' }, id: 'c1' }] },
      { content: '好。', usage: { inputTokens: 1, outputTokens: 2 }, tokenDelayMs: 0 },
      { content: '', error: '壞了' },
    ];
    expect(Config.parse({ turns })).toEqual({ turns });
  });

  it('空腳本與多出來的欄位都擋在載入期', () => {
    expect(Config.safeParse({ turns: [] }).success).toBe(false);
    expect(Config.safeParse({ turns: [{ content: '好。', extra: 1 }] }).success).toBe(false);
  });
});

describe('model.provider', () => {
  it('create 把凍結的腳本交給 build，每次是同一份', () => {
    const provider = scriptModelProvider({ turns: [{ content: '好。' }] });
    const seen: (readonly ScriptTurn[])[] = [];
    const build = (turns: readonly ScriptTurn[]): ModelPort => {
      seen.push(turns);
      return port;
    };
    expect(provider.create({ build })).toBe(port);
    provider.create({ build });
    expect(seen[0]).toEqual([{ content: '好。' }]);
    expect(seen[1]).toBe(seen[0]);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(Object.isFrozen(seen[0]![0])).toBe(true);
  });

  it('改設定物件不影響已經綁好的腳本', () => {
    const config = { turns: [{ content: '原本的。' }] };
    const provider = scriptModelProvider(config);
    config.turns[0]!.content = '改過的。';
    let got: readonly ScriptTurn[] = [];
    provider.create({
      build: (turns) => {
        got = turns;
        return port;
      },
    });
    expect(got).toEqual([{ content: '原本的。' }]);
  });
});

describe('apply', () => {
  it('只回 model.provider', async () => {
    const provided = (await apply(
      {} as never,
      { turns: [{ content: '好。' }] },
      new AbortController().signal,
    )) as Record<string, unknown>;
    expect(Object.keys(provided)).toEqual([MODEL_PROVIDER_SERVICE.name]);
  });
});
