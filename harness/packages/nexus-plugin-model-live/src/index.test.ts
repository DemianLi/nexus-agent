import { LIVE_MODEL_ID, MODEL_CATALOG_SERVICE, MODEL_PROVIDER_SERVICE } from '@nexus/model';
import type { LiveModelConfig, ModelPort } from '@nexus/model';
import { describe, expect, it } from 'vitest';

import { apply, Config, liveModelServices, manifest } from './index.js';

/**
 * 這裡只驗插件自己：manifest、兩個服務的形狀與 `create` 怎麼轉交。
 * 宿主那一側（照列讀服務、`--live` 經這一列建模型）在 `harness/apps/harness` 的 `live-model-plugin.test.ts` 與 `model-port.test.ts`。
 */
const port = {} as ModelPort;

function shipped(): LiveModelConfig {
  return Config.parse({});
}

describe('manifest', () => {
  it('是 v2、id 是 live-model，提供 model.provider 與 model.catalog', () => {
    expect(manifest.id).toBe(LIVE_MODEL_ID);
    expect(manifest.contract).toBe('v2');
    expect(manifest.provides.map((provide) => provide.token)).toEqual([
      MODEL_PROVIDER_SERVICE.name,
      MODEL_CATALOG_SERVICE.name,
    ]);
    expect(manifest.config).toBe(Config);
  });
});

describe('model.provider', () => {
  it('省略 modelId 時把這一列的設定原樣交給 build，extra 照轉', () => {
    const config = shipped();
    const seen: unknown[] = [];
    const built = liveModelServices(config).provider.create({
      build: (bound, extra) => {
        seen.push(bound, extra);
        return port;
      },
      extra: 'x',
    });
    expect(built).toBe(port);
    expect(seen).toEqual([config, 'x']);
  });

  it('指定型錄裡的另一顆時只換 modelId', () => {
    const base = shipped();
    const first = base.models[0]!;
    const other = { ...first, id: `${first.id}-另一顆` };
    const config: LiveModelConfig = { ...base, models: [...base.models, other] };
    let bound: LiveModelConfig | undefined;
    liveModelServices(config).provider.create({
      build: (received) => {
        bound = received;
        return port;
      },
      modelId: other.id,
      extra: undefined,
    });
    expect(bound).toEqual({ ...config, modelId: other.id });
  });

  it('不在型錄裡的 modelId 拋，訊息列出型錄', () => {
    const config = shipped();
    expect(() =>
      liveModelServices(config).provider.create({
        build: () => port,
        modelId: '沒有這顆',
        extra: undefined,
      }),
    ).toThrow(/模型 "沒有這顆" 不在 live-model 的型錄裡/u);
  });
});

describe('model.catalog', () => {
  it('是凍結的深拷貝，預設模型是這一列的 modelId', () => {
    const config = shipped();
    const { catalog } = liveModelServices(config);
    expect(catalog.defaultModelId).toBe(config.modelId);
    expect(catalog.models).toEqual(config.models);
    expect(catalog.models[0]).not.toBe(config.models[0]);
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.models)).toBe(true);
    expect(Object.isFrozen(catalog.models[0])).toBe(true);
  });
});

describe('apply', () => {
  it('回兩個服務，鍵是服務名', async () => {
    const provided = (await apply({} as never, shipped(), new AbortController().signal)) as Record<
      string,
      unknown
    >;
    expect(Object.keys(provided).sort()).toEqual(
      [MODEL_CATALOG_SERVICE.name, MODEL_PROVIDER_SERVICE.name].sort(),
    );
  });
});
