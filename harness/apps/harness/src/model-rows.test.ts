/**
 * `model-rows.ts`：照列取 `model.provider`／`model.catalog`，交宿主的建構函式。
 *
 * 組裝根整條路（`--live` 的主模型、標題、子代理、模型選擇）在 `live-model-config.test.ts`、`model-selection.test.ts`；
 * 這裡只管這幾支自己的出口。
 */

import type { PluginEntry } from '@nexus/core';
import { LIVE_MODEL_ID, MODEL_PROVIDER_SERVICE, SCRIPT_MODEL_ID } from '@nexus/model';
import type { ModelPort } from '@nexus/model';
import { liveModelServices } from '@nexus/plugin-model-live';
import type { LiveModelProvider } from '@nexus/plugin-model-live';
import { beforeAll, describe, expect, it } from 'vitest';

import { shippedPlugins, withScriptedModel } from './fixtures.js';
import { liveModelConfigSchema } from './live-model-config.js';
import { modelRowOf } from './plugin-config.js';
import { asChatModel, liveModelSource, liveModelSourceOf, scriptedModelOf } from './model-rows.js';
import { ScriptedChatModel } from './scripted-model.js';

let shipped: readonly PluginEntry[];
beforeAll(async () => {
  shipped = await shippedPlugins();
});

const rowOf = (id: string): PluginEntry => {
  const found = shipped.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`出貨清單上沒有 ${id}`);
  return found;
};

describe('asChatModel', () => {
  it('是 BaseChatModel：原樣交回', () => {
    const model = new ScriptedChatModel({ turns: [{ content: '好。' }] });
    expect(asChatModel(model as unknown as ModelPort, 'cli-script')).toBe(model);
  });

  it('不是 BaseChatModel：拋，指名那一列', () => {
    expect(() => asChatModel({} as ModelPort, 'live-model')).toThrow(
      /live-model 交出的模型不是 BaseChatModel/u,
    );
  });
});

describe('liveModelSourceOf', () => {
  it('出貨清單：取 live-model 那一列，型錄的預設模型是那一列的 modelId', () => {
    const source = liveModelSourceOf(shipped);
    expect(source.row).toBe(LIVE_MODEL_ID);
    expect(source.catalog.defaultModelId).toBe(liveModelConfigSchema.parse({}).modelId);
  });

  it('那一列只提供 model.provider、沒有 model.catalog：拋，指名那一列', () => {
    const entry = rowOf(LIVE_MODEL_ID);
    const providerOnly: PluginEntry = {
      ...entry,
      plugin: {
        ...entry.plugin,
        [Symbol.for('nexus.model-row-services')]: {
          rowId: LIVE_MODEL_ID,
          config: entry.config,
          services: { provider: {} },
        },
      } as never,
    };
    const plugins = shipped.map((each) => (each.id === LIVE_MODEL_ID ? providerOnly : each));
    expect(() => liveModelSourceOf(plugins)).toThrow(
      /沒有啟用的 live-model 那一列.*model\.catalog/u,
    );
  });
});

describe('liveModelSource 的 create', () => {
  function recording(): { provider: LiveModelProvider; seen: unknown[] } {
    const seen: unknown[] = [];
    const model = new ScriptedChatModel({ turns: [{ content: '好。' }] });
    const provider: LiveModelProvider = {
      create(options) {
        seen.push(options);
        return model as unknown as ModelPort;
      },
    };
    return { provider, seen };
  }
  const catalog = liveModelServices(liveModelConfigSchema.parse({})).catalog;

  it('沒給 modelId：選項裡沒有 modelId，交給供應端用那一列的預設', () => {
    const { provider, seen } = recording();
    liveModelSource(LIVE_MODEL_ID, { provider, catalog }).create({ purpose: 'session-title' });
    expect(seen[0]).not.toHaveProperty('modelId');
    expect(seen[0]).toMatchObject({ extra: { purpose: 'session-title' } });
  });

  it('給了 modelId：原樣交給供應端', () => {
    const { provider, seen } = recording();
    liveModelSource(LIVE_MODEL_ID, { provider, catalog }).create({ modelId: 'other' });
    expect(seen[0]).toMatchObject({ modelId: 'other' });
  });
});

describe('scriptedModelOf', () => {
  it('cli-script 那一列：照它的腳本建 ScriptedChatModel', () => {
    expect(scriptedModelOf(rowOf(SCRIPT_MODEL_ID))).toBeInstanceOf(ScriptedChatModel);
  });

  it('不是腳本供應端的列（live-model）：undefined，交給呼叫端決定', () => {
    expect(scriptedModelOf(rowOf(LIVE_MODEL_ID))).toBeUndefined();
  });
});

describe('modelRowOf：沒有樹的清單就地建', () => {
  const BRIDGE = Symbol.for('nexus.plugin-bridge');
  type Bridged = Record<symbol, { module: Record<string, unknown>; provides: readonly string[] }>;
  /** 換掉那一列橋接上的模組或宣告，其餘照出貨。 */
  const rewired = (
    id: string,
    change: (meta: Bridged[symbol]) => Partial<Bridged[symbol]>,
    config?: unknown,
  ): PluginEntry => {
    const entry = rowOf(id);
    const meta = (entry.plugin as unknown as Bridged)[BRIDGE];
    if (meta === undefined) throw new Error(`${id} 不是走橋接的列`);
    return {
      ...entry,
      ...(config !== undefined && { config }),
      plugin: { ...entry.plugin, [BRIDGE]: { ...meta, ...change(meta) } } as never,
    };
  };

  it('不是走橋接的列：undefined', () => {
    const plain = shipped.find(
      (entry) =>
        (entry.plugin as unknown as Bridged)[Symbol.for('nexus.plugin-bridge')] === undefined,
    );
    if (plain === undefined) throw new Error('出貨清單上沒有不走橋接的列');
    expect(modelRowOf(plain)).toBeUndefined();
  });

  it('走橋接、卻沒宣告提供模型服務：undefined', () => {
    expect(modelRowOf(rewired(LIVE_MODEL_ID, () => ({ provides: [] })))).toBeUndefined();
  });

  it('設定驗不過：拋，指名那一列與那一格', () => {
    expect(() => modelRowOf({ ...rowOf(LIVE_MODEL_ID), config: { modelId: 42 } })).toThrow(
      /live-model 的 config 驗不過：modelId/u,
    );
  });

  it('apply 是非同步的：拋，指名那一列', () => {
    const entry = rewired(LIVE_MODEL_ID, (meta) => ({
      module: { ...meta.module, apply: () => Promise.resolve({}) },
    }));
    expect(() => modelRowOf(entry)).toThrow(/live-model 的 apply 是非同步的/u);
  });

  it('apply 回的服務不是物件：那一格不放進服務', () => {
    const entry = rewired(LIVE_MODEL_ID, (meta) => ({
      module: {
        ...meta.module,
        apply: () => ({ [MODEL_PROVIDER_SERVICE.name]: 'not-an-object' }),
      },
    }));
    expect(modelRowOf(entry)).toEqual({ manifestId: LIVE_MODEL_ID, services: {} });
  });

  it('出貨的 live-model：provider 與 catalog 兩格都在', () => {
    const services = modelRowOf(rowOf(LIVE_MODEL_ID))?.services;
    expect(services?.provider).toBeDefined();
    expect(services?.catalog).toBeDefined();
  });
});

describe('withScriptedModel', () => {
  it('清單上有 cli-script：覆寫那一列的腳本、不另插一列，選擇列指向它', () => {
    const replaced = withScriptedModel([...shipped], [{ content: '換過的。' }]);
    expect(replaced.map((entry) => entry.id)).toEqual(shipped.map((entry) => entry.id));
    expect(replaced.find((entry) => entry.id === SCRIPT_MODEL_ID)?.config).toEqual({
      turns: [{ content: '換過的。' }],
    });
    expect(replaced.find((entry) => entry.id === 'agent-default-model')?.config).toEqual({
      provider: SCRIPT_MODEL_ID,
    });
  });

  it('清單上沒有選擇列：拋，指名那一列', () => {
    const without = shipped.filter((entry) => entry.id !== 'agent-default-model');
    expect(() => withScriptedModel([...without], [{ content: '好。' }])).toThrow(
      /清單上沒有 agent-default-model 那一列，換不了模型/u,
    );
  });

  it('清單上沒有 cli-script：拋，指名那一列', () => {
    const without = shipped.filter((entry) => entry.id !== SCRIPT_MODEL_ID);
    expect(() => withScriptedModel([...without], [{ content: '好。' }])).toThrow(
      /清單上沒有 cli-script 那一列，換不了模型/u,
    );
  });
});
