import { configFields, configToJsonSchema } from '@nexus/core';
import { mcpConfigSchema } from '@nexus/plugin-mcp';
import { planModeConfigSchema } from '@nexus/plugin-plan-mode';
import { presentConfigSchema } from '@nexus/plugin-present';
import { declareSubmitChecks } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { CONFIG_FORM_GAPS, configFormProblems } from './kernel-conformance-config-form.js';
import type { ConfigFormGap } from './kernel-conformance-config-form.js';

const guidanceGap = (reason: string): ConfigFormGap => ({
  manifestId: 'plan-mode',
  packageName: '@nexus/plugin-plan-mode',
  kind: 'refine',
  path: ['guidance'],
  reason,
  closingIssue: 1,
});
const GAPS = [guidanceGap('a'), guidanceGap('b')];

const config = z.strictObject({
  name: z.string(),
  rounds: z.number().default(3),
  note: z.string().optional(),
});
const fields = configFields(configToJsonSchema(config).schema);

describe('config-form 格', () => {
  it('從 schema 產生的欄位清單：過', () => {
    expect(configFormProblems('x', config)).toEqual([]);
  });

  it('清單少一欄、多一欄：紅，指名那一欄', () => {
    expect(configFormProblems('x', config, fields.slice(1))).toEqual(['表單少了欄位 name']);
    expect(
      configFormProblems('x', config, [
        ...fields,
        { name: 'extra', type: 'string', required: false },
      ]),
    ).toEqual(['表單多了 schema 沒有的欄位 extra']);
  });

  it('必填或預設值標錯：紅', () => {
    const [name, rounds, note] = fields;
    expect(
      configFormProblems('x', config, [{ ...name!, required: false }, rounds!, note!]),
    ).toEqual(['欄位 name 的必填標錯：表單寫 false']);
    expect(configFormProblems('x', config, [name!, { ...rounds!, default: 4 }, note!])).toEqual([
      '欄位 rounds 的預設值跟省略時 schema 給的不一樣',
    ]);
  });

  it('省略時沒有值的欄位卻寫了 default、省略得掉的欄位寫成必填：紅', () => {
    const [name, rounds, note] = fields;
    expect(configFormProblems('x', config, [{ ...name!, default: 'x' }, rounds!, note!])).toEqual([
      '欄位 name 的預設值跟省略時 schema 給的不一樣',
    ]);
    expect(configFormProblems('x', config, [name!, rounds!, { ...note!, required: true }])).toEqual(
      ['欄位 note 的必填標錯：表單寫 true'],
    );
  });

  it('多出來的欄位名撞到原型上的屬性：照樣算多了', () => {
    expect(
      configFormProblems('x', config, [
        ...fields,
        { name: 'constructor', type: 'string', required: false },
      ]),
    ).toEqual(['表單多了 schema 沒有的欄位 constructor']);
  });

  it('預設值物件裡值是 undefined 的鍵不算不一樣', () => {
    const nested = z.strictObject({
      exporter: z.object({ url: z.string().optional() }).default({ url: undefined }),
    });
    expect(configFormProblems('x', nested)).toEqual([]);
  });

  it('掛在整份設定上的限制：紅，位置寫根', () => {
    const refined = z.strictObject({ name: z.string() }).refine(() => true);
    expect(configFormProblems('x', refined)).toEqual([
      '設定有表單帶不出來的限制 refine（根），不在已知缺口表（CONFIG_FORM_GAPS）',
    ]);
  });

  it('別顆插件的缺口不放行這一顆', () => {
    const guidance = z.strictObject({
      guidance: z
        .string()
        .refine(() => true)
        .refine(() => true),
    });
    const unlisted =
      '設定有表單帶不出來的限制 refine（guidance），不在已知缺口表（CONFIG_FORM_GAPS）';
    expect(configFormProblems('echo', guidance, undefined, GAPS)).toEqual([unlisted, unlisted]);
  });

  it('不在缺口表的限制：紅', () => {
    const refined = z.strictObject({ name: z.string().refine(() => true) });
    expect(configFormProblems('x', refined)).toEqual([
      '設定有表單帶不出來的限制 refine（name），不在已知缺口表（CONFIG_FORM_GAPS）',
    ]);
  });

  it('缺口表逐筆對：同一處多一條就紅，少了也紅', () => {
    const guidance = (count: number) => {
      let field = z.string();
      for (let i = 0; i < count; i += 1) field = field.refine(() => true);
      return z.strictObject({ guidance: field });
    };
    expect(configFormProblems('plan-mode', guidance(2), undefined, GAPS)).toEqual([]);
    expect(configFormProblems('plan-mode', guidance(3), undefined, GAPS)).toEqual([
      '設定有表單帶不出來的限制 refine（guidance），不在已知缺口表（CONFIG_FORM_GAPS）',
    ]);
    expect(configFormProblems('plan-mode', guidance(1), undefined, GAPS)).toEqual([
      '已知缺口 refine（guidance） 已經不在，從 CONFIG_FORM_GAPS 刪掉',
    ]);
  });

  it('缺口表是空的（#3614）', () => {
    expect(CONFIG_FORM_GAPS).toEqual([]);
  });

  it('缺口表每一筆都有理由與卡號', () => {
    for (const gap of CONFIG_FORM_GAPS) {
      expect(gap.reason, gap.manifestId).not.toBe('');
      expect(gap.closingIssue, gap.manifestId).toBeGreaterThan(0);
    }
  });
});

const unlisted = (path: string) =>
  `設定有表單帶不出來的限制 refine（${path}），不在已知缺口表（CONFIG_FORM_GAPS）`;

describe('提交時才查的宣告（#3614）', () => {
  it('宣告過的 refine 過；同一節點多出來的沒宣告的紅', () => {
    const declared = z
      .string()
      .refine(() => true)
      .meta(declareSubmitChecks('一條'));
    expect(configFormProblems('x', z.strictObject({ a: declared }))).toEqual([]);
    expect(configFormProblems('x', z.strictObject({ a: declared.refine(() => true) }))).toEqual([
      unlisted('a'),
    ]);
  });

  it('宣告不抵別的節點', () => {
    const config = z.strictObject({
      a: z.string().meta(declareSubmitChecks('x')),
      b: z.string().refine(() => true),
    });
    expect(configFormProblems('x', config)).toEqual([unlisted('b')]);
  });
});

describe('出貨的三顆插件（#3614）', () => {
  it('mcp：reconnect 與 approval 各一條宣告，仍是 partial，格過', () => {
    const result = configToJsonSchema(mcpConfigSchema);
    expect(result.status).toBe('partial');
    expect(result.losses).toEqual([
      { kind: 'refine', path: ['reconnect'] },
      { kind: 'refine', path: ['approval'] },
    ]);
    expect(result.submitChecks).toEqual([
      { path: ['reconnect'], description: '`initialDelayMs` 不大於 `maxDelayMs`' },
      { path: ['approval'], description: '`default` 是 `allow` 時不能寫 `exempt`' },
    ]);
    expect(configFormProblems('mcp', mcpConfigSchema)).toEqual([]);
  });

  it('plan-mode：guidance 兩條宣告，仍是 partial，格過', () => {
    const result = configToJsonSchema(planModeConfigSchema);
    expect(result.status).toBe('partial');
    expect(result.submitChecks).toEqual([
      { path: ['guidance'], description: '不能是空白' },
      { path: ['guidance'], description: '上限是 16384 個 UTF-8 位元組，不是字元數' },
    ]);
    expect(result.losses).toHaveLength(result.submitChecks.length);
    expect(configFormProblems('plan-mode', planModeConfigSchema)).toEqual([]);
  });

  it('present：complete，maxFiles 是正整數', () => {
    const result = configToJsonSchema(presentConfigSchema);
    expect(result.status).toBe('complete');
    const properties = result.schema?.['properties'] as Record<string, Record<string, unknown>>;
    expect(properties['maxFiles']).toMatchObject({ type: 'integer', exclusiveMinimum: 0 });
    expect(configFormProblems('present', presentConfigSchema)).toEqual([]);
  });

  it('突變：宣告過的節點多一條沒宣告的 refine，紅', () => {
    const guidance = planModeConfigSchema.shape.guidance.refine(() => true);
    const mutated = planModeConfigSchema.extend({ guidance });
    expect(configFormProblems('plan-mode', mutated)).toEqual([unlisted('guidance')]);
  });

  it('突變：別的節點多一條 refine，紅', () => {
    const startActive = planModeConfigSchema.shape.startActive.refine(() => true);
    const mutated = planModeConfigSchema.extend({ startActive });
    expect(configFormProblems('plan-mode', mutated)).toEqual([unlisted('startActive')]);
  });
});
