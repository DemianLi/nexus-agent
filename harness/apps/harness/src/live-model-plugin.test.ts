/**
 * `@nexus/plugin-model-live`（`live-model` 那一列）：插件與宿主各寫一份的常數相同，兩個服務的行為。
 *
 * 插件不 import `@nexus/core` 與宿主，所以金鑰名字的形狀與重試的三個出廠值在插件裡另寫了一份；這裡釘住兩份相同，
 * 一邊改了另一邊沒跟上就紅。`@nexus/model` 也不依賴 `@nexus/sdk`，宣告提交時才查的 `.meta` 鍵同樣另寫一份，由設定表單一致性那條釘住。
 */

import {
  DEFAULT_STREAM_RETRY_JITTER_RATIO as CORE_JITTER_RATIO,
  DEFAULT_STREAM_RETRY_MAX_DELAY_MS as CORE_MAX_DELAY_MS,
  DEFAULT_STREAM_RETRYABLE_CODES as CORE_RETRYABLE_CODES,
} from '@nexus/core';
import type { ModelPort } from '@nexus/model';
import {
  CREDENTIAL_NAME_PATTERN,
  DEFAULT_STREAM_RETRY_JITTER_RATIO,
  DEFAULT_STREAM_RETRY_MAX_DELAY_MS,
  DEFAULT_STREAM_RETRYABLE_CODES,
  DEFAULT_LIVE_MODEL_ENTRY,
  liveModelConfigSchema,
} from '@nexus/model';
import { manifest, liveModelServices } from '@nexus/plugin-model-live';
import type { LiveModelConfig } from '@nexus/model';
import { describe, expect, it } from 'vitest';

import { CREDENTIAL_NAME_PATTERN as HOST_CREDENTIAL_NAME_PATTERN } from './credentials.js';
import { configFormProblems } from './kernel-conformance-config-form.js';

const OTHER = { ...DEFAULT_LIVE_MODEL_ENTRY, id: 'nexus-test/other' };

const config = liveModelConfigSchema.parse({
  models: [DEFAULT_LIVE_MODEL_ENTRY, OTHER],
});

const fakePort = {} as ModelPort;

describe('插件另寫的常數與宿主、`@nexus/core` 相同', () => {
  it('金鑰名字的形狀', () => {
    expect(CREDENTIAL_NAME_PATTERN.source).toBe(HOST_CREDENTIAL_NAME_PATTERN.source);
    expect(CREDENTIAL_NAME_PATTERN.flags).toBe(HOST_CREDENTIAL_NAME_PATTERN.flags);
  });

  it('重試的三個出廠值', () => {
    expect(DEFAULT_STREAM_RETRY_MAX_DELAY_MS).toBe(CORE_MAX_DELAY_MS);
    expect(DEFAULT_STREAM_RETRY_JITTER_RATIO).toBe(CORE_JITTER_RATIO);
    expect([...DEFAULT_STREAM_RETRYABLE_CODES]).toEqual([...CORE_RETRYABLE_CODES]);
  });

  it('「提交時由伺服器查」的宣告：core 認得，設定表單一致性格沒有問題', () => {
    expect(configFormProblems(manifest.id, liveModelConfigSchema)).toEqual([]);
    expect(manifest.config).toBe(liveModelConfigSchema);
  });
});

describe('model.provider@1', () => {
  it('沒給 modelId：用那一列的設定原樣呼叫建構函式，extra 原樣轉交', () => {
    const seen: { config: LiveModelConfig; extra: unknown }[] = [];
    const extra = { purpose: 'session-title' };
    const port = liveModelServices(config).provider.create({
      build: (built, given) => {
        seen.push({ config: built, extra: given });
        return fakePort;
      },
      extra,
    });
    expect(port).toBe(fakePort);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.config).toBe(config);
    expect(seen[0]!.extra).toBe(extra);
  });

  it('給了型錄裡的另一顆：只換 modelId，其餘照那一列', () => {
    let built: LiveModelConfig | undefined;
    liveModelServices(config).provider.create({
      modelId: OTHER.id,
      build: (given) => {
        built = given;
        return fakePort;
      },
      extra: undefined,
    });
    expect(built).toEqual({ ...config, modelId: OTHER.id });
  });

  it('型錄裡沒有的 id：拋，訊息指名那個 id 與型錄，建構函式沒被呼叫', () => {
    let called = false;
    expect(() =>
      liveModelServices(config).provider.create({
        modelId: 'nexus-test/ghost',
        build: () => {
          called = true;
          return fakePort;
        },
        extra: undefined,
      }),
    ).toThrow(/"nexus-test\/ghost".*live-model.*nexus-test\/other/u);
    expect(called).toBe(false);
  });
});

describe('model.catalog@1', () => {
  it('預設模型與整份型錄，是凍結的深拷貝：改不到那一列的設定', () => {
    const { catalog } = liveModelServices(config);
    expect(catalog.defaultModelId).toBe(config.modelId);
    expect(catalog.models).toEqual(config.models);
    expect(catalog.models[0]).not.toBe(config.models[0]);
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.models)).toBe(true);
    expect(Object.isFrozen(catalog.models[0])).toBe(true);
  });
});
