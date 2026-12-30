/**
 * 每輪標籤在組裝點的那一段（#3950）：什麼時候掛分類器、分類模型 id 與推理等級怎麼驗、送出去的設定長什麼樣。
 *
 * **零憑證、零外部連線**：`createCliAgent` 帶 `--live` 只組裝不送請求，key 是假的；`turnLabelLlmFor` 的模型是替身。
 */

import { AIMessage } from '@langchain/core/messages';
import { SessionLog, toLoggedMessage } from '@nexus/core';
import type { ModelEntry } from '@nexus/model';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCliAgent, turnLabelLlmFor } from '../assembly-root.js';
import { DEFAULT_LIVE_MODEL_ENTRY, LIVE_API_KEY_ENV } from '../live-model.js';
import type { LiveModelConfig } from '../live-model-config.js';
import { loadDefaultPlugins } from '../plugin-config.js';
import { TITLE_REASONING_MAX_OUTPUT_TOKENS } from '../settings/thread-title-llm.js';
import { TURN_LABEL_MAX_OUTPUT_TOKENS } from '../settings/turn-label-llm.js';
import { turnLabelLlmConfigSchema } from '../settings/turn-label-llm.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import type { LabelModel } from './turn-label-llm.js';

const { tempDir } = useTempDirs();

describe('什麼時候掛分類器', () => {
  beforeEach(() => {
    vi.stubEnv(LIVE_API_KEY_ENV, 'nvapi-fake-for-loopback-only');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function enabledPlugins() {
    const { plugins } = await loadDefaultPlugins({ env: {} });
    return plugins.map((entry) =>
      entry.id === 'turn-label-llm' ? { ...entry, disabled: false } : entry,
    );
  }

  it('那一列開著：帶 --live 又給了 turnLabels 才掛；CLI 不給、沒帶 --live 都不掛', async () => {
    const plugins = await enabledPlugins();
    const turnLabels = { home: tempDir('nx-label-'), config: turnLabelLlmConfigSchema.parse({}) };
    const cases = [
      { invocation: { live: true, turnLabels }, mounted: true },
      { invocation: { live: true }, mounted: false },
      { invocation: { live: false, turnLabels }, mounted: false },
    ];
    for (const { invocation, mounted } of cases) {
      const built = await createCliAgent(invocation, plugins);
      try {
        expect(built.attachTurnLabels !== undefined).toBe(mounted);
      } finally {
        await built.dispose();
      }
    }
  }, 60_000);
});

describe('turnLabelLlmFor', () => {
  const LIVE_MODEL = {
    baseUrl: 'http://127.0.0.1:9/v1',
    retryPolicy: {
      mode: 'normal',
      maxRetries: 0,
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      retryableCodes: [],
    },
  } as unknown as LiveModelConfig;

  function entry(id: string, reasoningEfforts: ModelEntry['reasoningEfforts']): ModelEntry {
    const base = structuredClone(DEFAULT_LIVE_MODEL_ENTRY) as ModelEntry & {
      defaultEffort?: string;
    };
    delete base.defaultEffort;
    return { ...base, id, reasoningEfforts } as ModelEntry;
  }

  const MODELS = [
    entry('graded', { low: 'low', high: 'high' }),
    entry('can-off', { off: null, high: 'high' }),
  ];

  function live() {
    const created: { overrides: Record<string, unknown> }[] = [];
    const model = {
      invoke: async () =>
        new AIMessage({
          content: '{"topics":["general"],"status":"answered"}',
          response_metadata: { finish_reason: 'stop' },
        }),
    } as unknown as LabelModel;
    return {
      created,
      source: {
        catalog: { defaultModelId: 'graded', models: MODELS },
        create: (options: { overrides: Record<string, unknown> }) => {
          created.push(options);
          return model;
        },
      } as unknown as Parameters<typeof turnLabelLlmFor>[0],
    };
  }

  function config(fields: Record<string, unknown>) {
    return turnLabelLlmConfigSchema.parse(fields);
  }

  it('型錄沒有的 modelId：拋出，指名那一列與型錄', () => {
    const { source } = live();
    expect(() =>
      turnLabelLlmFor(source, LIVE_MODEL, config({ modelId: 'nope' }), tempDir('nx-'), undefined),
    ).toThrow(
      'turn-label-llm（#settings/turn-label-llm）的 modelId "nope" 不在 live-model 的 models 型錄裡',
    );
  });

  it('推理等級：宣告外的拋出；宣告過的照用；宣告了 off 的那顆一律關', () => {
    const { source, created } = live();
    expect(() =>
      turnLabelLlmFor(
        source,
        LIVE_MODEL,
        config({ reasoningEffort: 'medium' }),
        tempDir('nx-'),
        undefined,
      ),
    ).toThrow('reasoningEffort "medium" 不是模型 "graded" 宣告過的等級');
    turnLabelLlmFor(
      source,
      LIVE_MODEL,
      config({ reasoningEffort: 'high' }),
      tempDir('nx-'),
      undefined,
    );
    turnLabelLlmFor(
      source,
      LIVE_MODEL,
      config({ modelId: 'can-off', reasoningEffort: 'medium' }),
      tempDir('nx-'),
      undefined,
    );
    turnLabelLlmFor(source, LIVE_MODEL, config({}), tempDir('nx-'), undefined);
    expect(created.map(({ overrides }) => overrides['effort'])).toEqual(['high', 'off', undefined]);
    // 關不掉推理的那顆（graded）給推理留的上限，關得掉的（can-off）給一般的上限。
    expect(created.map(({ overrides }) => overrides['maxOutputTokens'])).toEqual([
      TITLE_REASONING_MAX_OUTPUT_TOKENS,
      TURN_LABEL_MAX_OUTPUT_TOKENS,
      TITLE_REASONING_MAX_OUTPUT_TOKENS,
    ]);
    // 沒有等級時連鍵都不帶：模型那一側把「沒給」當用預設。
    expect(Object.keys(created[2]!.overrides)).toEqual(['maxOutputTokens']);
  });

  it('這一列寫了 maxOutputTokens 就用它，不看模型關不關得掉推理', () => {
    const { source, created } = live();
    for (const modelId of ['graded', 'can-off']) {
      turnLabelLlmFor(
        source,
        LIVE_MODEL,
        config({ modelId, maxOutputTokens: 77 }),
        tempDir('nx-'),
        undefined,
      );
    }
    expect(created.map(({ overrides }) => overrides['maxOutputTokens'])).toEqual([77, 77]);
  });

  it('記下來的請求帶送出去的推理等級；沒有等級就不帶這一格', async () => {
    const { source } = live();
    const effortOf = async (fields: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const attach = turnLabelLlmFor(source, LIVE_MODEL, config(fields), tempDir('nx-'), undefined);
      const log = new SessionLog('t');
      const labels = attach(log, () => undefined);
      log.append('turn/start', { kind: 'message', text: '請假怎麼請？' });
      log.append('assistant/message', { message: toLoggedMessage(new AIMessage('填表。')) });
      log.append('turn/end', {});
      const end = Date.now() + 5000;
      while (!log.events.some((event) => event.type === 'turn/label') && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await labels.detach();
      const request = log.events.find((event) => event.type === 'turn/label-request');
      return request?.data as Record<string, unknown>;
    };
    expect((await effortOf({ reasoningEffort: 'high' }))['reasoningEffort']).toBe('high');
    expect(Object.hasOwn(await effortOf({}), 'reasoningEffort')).toBe(false);
  });
});
