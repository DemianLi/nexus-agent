import { configFields, configToJsonSchema } from '@nexus/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { CONFIG_FORM_GAPS, configFormProblems } from './kernel-conformance-config-form.js';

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
    expect(configFormProblems('plan-mode', guidance(2))).toEqual([]);
    expect(configFormProblems('plan-mode', guidance(3))).toEqual([
      '設定有表單帶不出來的限制 refine（guidance），不在已知缺口表（CONFIG_FORM_GAPS）',
    ]);
    expect(configFormProblems('plan-mode', guidance(1))).toEqual([
      '已知缺口 refine（guidance） 已經不在，從 CONFIG_FORM_GAPS 刪掉',
    ]);
  });

  it('缺口表每一筆都有理由與卡號', () => {
    for (const gap of CONFIG_FORM_GAPS) {
      expect(gap.reason, gap.manifestId).not.toBe('');
      expect(gap.closingIssue, gap.manifestId).toBeGreaterThan(0);
    }
  });
});
