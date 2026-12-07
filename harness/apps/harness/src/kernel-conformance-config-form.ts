/** @module */

import { isDeepStrictEqual } from 'node:util';

import { configFields, configToJsonSchema } from '@nexus/core';
import type {
  ConfigField,
  ConfigSchemaLoss,
  ConfigSchemaLossKind,
  ConfigSubmitCheck,
} from '@nexus/core';
import type { z } from 'zod';

export interface ConfigFormGap extends ConfigSchemaLoss {
  readonly manifestId: string;
  readonly packageName: string;
  readonly reason: string;
  readonly closingIssue: number;
}

export const CONFIG_FORM_GAPS: readonly ConfigFormGap[] = [];

const lossKey = (kind: ConfigSchemaLossKind, path: readonly string[]): string =>
  `${kind}（${path.length === 0 ? '根' : path.join('.')}）`;

function lossProblems(
  losses: readonly ConfigSchemaLoss[],
  submitChecks: readonly ConfigSubmitCheck[],
  gaps: readonly ConfigFormGap[],
): string[] {
  const declared = submitChecks.map((check) => lossKey('refine', check.path));
  const unmatched = gaps.map((gap) => lossKey(gap.kind, gap.path));
  const problems: string[] = [];
  for (const loss of losses) {
    const key = lossKey(loss.kind, loss.path);
    const submitIndex = declared.indexOf(key);
    if (submitIndex >= 0) {
      declared.splice(submitIndex, 1);
      continue;
    }
    const index = unmatched.indexOf(key);
    if (index >= 0) unmatched.splice(index, 1);
    else problems.push(`設定有表單帶不出來的限制 ${key}，不在已知缺口表（CONFIG_FORM_GAPS）`);
  }
  return [
    ...problems,
    ...unmatched.map((key) => `已知缺口 ${key} 已經不在，從 CONFIG_FORM_GAPS 刪掉`),
  ];
}

function problemsAgainstZodShape(config: z.ZodObject, fields: readonly ConfigField[]): string[] {
  const shape: Readonly<Record<string, z.ZodType>> = config.shape;
  const problems: string[] = [];
  const listed = new Set(fields.map((field) => field.name));
  for (const name of Object.keys(shape)) {
    if (!listed.has(name)) problems.push(`表單少了欄位 ${name}`);
  }
  for (const field of fields) {
    const schema = Object.hasOwn(shape, field.name) ? shape[field.name] : undefined;
    if (schema === undefined) {
      problems.push(`表單多了 schema 沒有的欄位 ${field.name}`);
      continue;
    }
    const omitted = schema.safeParse(undefined);
    if (field.required === omitted.success) {
      problems.push(`欄位 ${field.name} 的必填標錯：表單寫 ${String(field.required)}`);
    }
    const fallback = omitted.success ? omitted.data : undefined;
    const sameDefault =
      fallback === undefined
        ? !Object.hasOwn(field, 'default')
        : isDeepStrictEqual(field.default, JSON.parse(JSON.stringify(fallback)));
    if (!sameDefault) problems.push(`欄位 ${field.name} 的預設值跟省略時 schema 給的不一樣`);
  }
  return problems;
}

/**
 * 宣告過「提交時才查」的 `refine` 算過（{@link configToJsonSchema} 的 `submitChecks`），其餘表單帶不出來的限制要在缺口表上。
 *
 * @param id - manifest 的 `id`，對缺口表用。
 * @param config - manifest 的設定 schema。
 * @param fields - 省略就是從 `config` 產生的那一份。
 * @param gaps - 已知缺口表，省略即 {@link CONFIG_FORM_GAPS}。
 * @returns 不合格的地方；空陣列即過。
 */
export function configFormProblems(
  id: string,
  config: z.ZodObject,
  fields?: readonly ConfigField[],
  gaps: readonly ConfigFormGap[] = CONFIG_FORM_GAPS,
): string[] {
  const converted = configToJsonSchema(config);
  return [
    ...lossProblems(
      converted.losses,
      converted.submitChecks,
      gaps.filter((gap) => gap.manifestId === id),
    ),
    ...problemsAgainstZodShape(config, fields ?? configFields(converted.schema)),
  ];
}
