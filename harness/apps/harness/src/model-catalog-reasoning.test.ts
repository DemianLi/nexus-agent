/**
 * **型錄的推理強度宣告驗證**。
 *
 * 空 dict、`off` 以外的等級沒有線上的寫法、值是空字串、`off` 與 `default` 以外的等級沒有 `thinking.effort` 佔位符（送不出去）、
 * `defaultEffort` 不是宣告過的等級，都在載入時拒收，訊息指名是哪一顆模型的哪一級。收下的話，`{}` 會讓 `selectableEfforts` 回空清單，選單上不出現強度，
 * 也看不出是設定寫錯。
 *
 * **不要求「`off` 以外至少一級」**：nexus 裡 `default` 是隱含的等級，`{ off: null }` 是有意義的宣告，所以它要照常過，
 * 而且 `selectableEfforts` 回 `['off']`。
 *
 * 照常過的那一組**用產品實際載入的設定跑**（`loadDefaultPlugins`，CLI 與 serve 兩份出廠清單），不另抄一份。
 */

import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { DEFAULT_LIVE_MODEL_ENTRY, DEFAULT_LIVE_MODEL_ID } from './live-model.js';
import { effortBody, modelCatalogSchema, modelEntrySchema, titleEffort } from '@nexus/model';
import { selectableEfforts } from './model-selection-host.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { liveModelConfigForModel, liveModelConfigSchema } from './live-model-config.js';
import { startupRowConfig } from './settings/startup.js';
import { LIVE_MODEL_ID } from '@nexus/model';

const ID = 'nexus-test/reasoning-model';

/** 一筆合格條目，`reasoningEfforts` 換成 `efforts`（`undefined` 就是整格不寫）。 */
function entryWith(efforts: unknown): Record<string, unknown> {
  return {
    id: ID,
    contextWindow: 32_768,
    maxTokens: 4096,
    ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
  };
}

/** 解析失敗時每一條問題的訊息（一行一條）；沒拋就讓測試紅。 */
function failureOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ZodError) {
      return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n');
    }
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('應該解析失敗，卻過了');
}

describe('reasoningEfforts：寫錯的宣告在載入時拒收，指名哪一顆的哪一級', () => {
  it.each([
    ['空 dict', {}, /reasoningEfforts 是空的/],
    [
      '寫了 reasoningEfforts: 卻沒給值（YAML 的 null，與空 dict 併成一則）',
      null,
      /reasoningEfforts 是空的/,
    ],
    ['非 off 的等級沒有線上的寫法', { low: null }, /reasoningEfforts\.low 沒有線上的寫法/],
    [
      'default 也一樣（只有 off 可以留空）',
      { off: null, default: null },
      /reasoningEfforts\.default 沒有線上的寫法/,
    ],
    ['值是空字串', { low: '' }, /reasoningEfforts\.low 不能是空字串/],
    ['off 寫成空字串（null 才是沒有寫法）', { off: '' }, /reasoningEfforts\.off 不能是空字串/],
  ] as const)('%s', (_name, efforts, expected) => {
    for (const parse of [
      () => modelEntrySchema.parse(entryWith(efforts)),
      () => liveModelConfigSchema.parse({ models: [entryWith(efforts)] }),
    ]) {
      const message = failureOf(parse);
      expect(message).toContain(`"${ID}"`);
      expect(message).toMatch(expected);
    }
  });

  it('多個等級壞掉時一起指名，不只報第一個', () => {
    const message = failureOf(() => modelEntrySchema.parse(entryWith({ low: null, high: '' })));
    expect(message).toMatch(/reasoningEfforts\.low/);
    expect(message).toMatch(/reasoningEfforts\.high/);
  });

  it('型錄裡壞的是第二筆：路徑指到那一筆，訊息指名那一顆', () => {
    const good = entryWith({ off: null });
    const bad = { ...entryWith({ low: '' }), id: 'nexus-test/second' };
    const message = failureOf(() => modelCatalogSchema.parse([good, bad]));
    expect(message).toContain('"nexus-test/second"');
    expect(message).not.toContain(`"${ID}"`);
  });
});

function leveled(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...entryWith({ low: 'low', high: 'high' }),
    compat: { chatTemplateKwargs: { reasoning_effort: { $var: 'thinking.effort' } } },
    ...extra,
  };
}

describe('#3796：送不出去的等級與 defaultEffort 寫錯，載入時拒收', () => {
  it('off 與 default 以外的等級，沒有 thinking.effort 佔位符', () => {
    const message = failureOf(() =>
      modelEntrySchema.parse({
        ...entryWith({ off: null, low: 'low' }),
        compat: { chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled' } } },
      }),
    );
    expect(message).toContain(`"${ID}"`);
    expect(message).toMatch(/reasoningEfforts\.low 送不出去/);
  });

  it.each([
    [
      '沒宣告的等級',
      leveled({ defaultEffort: 'xhigh' }),
      /defaultEffort "xhigh" 不在 reasoningEfforts/,
    ],
    ['default（保留名）', leveled({ defaultEffort: 'default' }), /defaultEffort 不能是 default/],
    [
      '這顆沒宣告等級',
      { ...entryWith(undefined), defaultEffort: 'low' },
      /defaultEffort "low" 不在/,
    ],
  ] as const)('defaultEffort 是%s', (_name, entry, expected) => {
    const message = failureOf(() => modelEntrySchema.parse(entry));
    expect(message).toContain(`"${ID}"`);
    expect(message).toMatch(expected);
  });
});

describe('#3796 effortBody：等級解成請求 body', () => {
  const template = {
    enable_thinking: { $var: 'thinking.enabled' as const },
    reasoning_effort: { $var: 'thinking.effort' as const },
    literal: 'x',
  };
  const entry = (offWire: string | null) =>
    modelEntrySchema.parse({
      ...entryWith({ off: offWire, low: 'low-wire' }),
      compat: { chatTemplateKwargs: template },
    });

  it('一般等級：thinking.enabled 解成 true、thinking.effort 解成那一級的值，字面值照抄', () => {
    expect(effortBody(entry(null), 'low')).toEqual({
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'low-wire', literal: 'x' },
    });
  });

  it('off：thinking.enabled 解成 false；off 的值是 null 時 thinking.effort 那一格不送，有值就送', () => {
    expect(effortBody(entry(null), 'off')).toEqual({
      chat_template_kwargs: { enable_thinking: false, literal: 'x' },
    });
    expect(effortBody(entry('none'), 'off')).toEqual({
      chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'none', literal: 'x' },
    });
  });

  it('沒給等級或 default：什麼都不加；沒宣告的等級拋', () => {
    expect(effortBody(entry(null), undefined)).toEqual({});
    expect(effortBody(entry(null), 'default')).toEqual({});
    expect(() => effortBody(entry(null), 'high')).toThrow(/沒有宣告推理等級 "high"/);
  });
});

describe('reasoningEfforts：合格的宣告照常過', () => {
  it.each([
    ['整格不寫', undefined],
    ['false（這顆不推理）', false],
    ['{ off: null }（第四條不搬：可以關、預設照模型自己的）', { off: null }],
    ['出廠那一筆的寫法', { off: null, default: 'default' }],
  ] as const)('%s', (_name, efforts) => {
    expect(() => modelEntrySchema.parse(entryWith(efforts))).not.toThrow();
  });

  it('有線上寫法的等級，配 thinking.effort 佔位符與 defaultEffort', () => {
    expect(() => modelEntrySchema.parse(leveled({ defaultEffort: 'high' }))).not.toThrow();
  });

  it('{ off: null } 的可選等級是 off（把第四條也搬進來，這一條就會連帶變紅）', () => {
    const entry = modelEntrySchema.parse(entryWith({ off: null }));
    expect(selectableEfforts(entry)).toEqual(['off']);
  });

  it('出廠預設那一筆與 liveModelConfigForModel 合成的條目都過', () => {
    expect(() => modelEntrySchema.parse(DEFAULT_LIVE_MODEL_ENTRY)).not.toThrow();
    for (const model of [DEFAULT_LIVE_MODEL_ID, 'some/other-model']) {
      const config = liveModelConfigForModel(model);
      expect(() => liveModelConfigSchema.parse(config)).not.toThrow();
      expect(() => modelCatalogSchema.parse(config.models)).not.toThrow();
    }
  });

  it.each([
    ['CLI', false],
    ['serve', true],
  ] as const)('產品實際載入的出廠設定（%s）每一筆條目都過', async (_name, serve) => {
    const { plugins, dropped } = await loadDefaultPlugins({ env: {}, serve });
    // **live-model 那一列沒被停用**：設定驗不過時那一列會被標成停用、退回 schema 預設的 1 筆（`DEFAULT_LIVE_MODEL_ENTRY`），那一筆本身就宣告了
    // 推理等級，下面兩句照樣綠——所以要先斷言沒有任何一列掉了，而且型錄是出廠那份（不只是退回的那一筆）。
    expect(dropped).toEqual([]);
    const { models } = startupRowConfig(plugins, LIVE_MODEL_ID, liveModelConfigSchema);
    expect(models.length).toBeGreaterThan(1);

    expect(() => modelCatalogSchema.parse(models)).not.toThrow();
    // 前提：出廠設定裡真的有宣告了推理等級的條目，不然上面那句只是在驗一份沒有推理宣告的型錄。
    expect(models.some((entry) => typeof entry.reasoningEfforts === 'object')).toBe(true);
  });
});

describe('titleEffort：標題用哪一級', () => {
  const entry = modelEntrySchema.parse({
    id: 'nexus-test/no-off',
    contextWindow: 131_007,
    maxTokens: 4096,
    reasoningEfforts: { default: 'default', low: 'low', high: 'high' },
    defaultEffort: 'high',
    compat: { chatTemplateKwargs: { reasoning_effort: { $var: 'thinking.effort' } } },
  });

  it('設了宣告過的等級：用它', () => {
    expect(titleEffort(entry, 'low')).toBe('low');
  });

  it('設成 default：等於沒設，用 defaultEffort，記的跟送的一致', () => {
    expect(titleEffort(entry, 'default')).toBe('high');
    expect(effortBody(entry, titleEffort(entry, 'default'))).toEqual({
      chat_template_kwargs: { reasoning_effort: 'high' },
    });
  });

  it('宣告了 off：一律關推理', () => {
    const offEntry = modelEntrySchema.parse({
      id: 'nexus-test/off',
      contextWindow: 131_007,
      maxTokens: 4096,
      reasoningEfforts: { off: null },
    });
    expect(titleEffort(offEntry, 'low')).toBe('off');
  });
});
