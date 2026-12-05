/**
 * 新一致性套件的 `config-form` 格（`kernel-conformance.ts`，設計 14.2 第 5 項）：manifest 的設定 schema 產出的
 * 欄位清單（`configFields`），跟那份 schema 實際收什麼比。
 *
 * 比的另一側是 zod 的行為，不是同一份 JSON Schema：欄位名對 `shape` 的鍵，必填與預設值對每欄
 * `safeParse(undefined)`。型別與說明不比（由 `configFields` 自己的單元測試核）。
 *
 * 轉不出來的限制（`partial`）算不過；{@link CONFIG_FORM_GAPS} 上的那幾筆在這一格放行，改由切換 gate 報
 * （`switch-gate.ts` 的 `config-form` 格）。
 *
 * @module
 */

import { isDeepStrictEqual } from 'node:util';

import { configFields, configToJsonSchema } from '@nexus/core';
import type { ConfigField, ConfigSchemaLossKind } from '@nexus/core';
import type { z } from 'zod';

export interface ConfigFormGap {
  /** manifest 的 `id`。 */
  readonly id: string;
  /** 套件名。 */
  readonly plugin: string;
  readonly kind: ConfigSchemaLossKind;
  /** `configToJsonSchema` 的 `losses[].path`。同一處有兩條限制就列兩筆。 */
  readonly path: readonly string[];
  readonly reason: string;
  /** 收掉它的卡。 */
  readonly card: number;
}

export const CONFIG_FORM_GAPS: readonly ConfigFormGap[] = [
  {
    id: 'mcp',
    plugin: '@nexus/plugin-mcp',
    kind: 'refine',
    path: ['reconnect'],
    reason: '`initialDelayMs` 不大於 `maxDelayMs` 是跨欄位比較，JSON Schema 講不出來',
    card: 3614,
  },
  {
    id: 'mcp',
    plugin: '@nexus/plugin-mcp',
    kind: 'refine',
    path: ['approval'],
    reason: '`default` 是 `allow` 時不能寫 `exempt`，是跨欄位條件、用 `superRefine` 查',
    card: 3614,
  },
  {
    id: 'plan-mode',
    plugin: '@nexus/plugin-plan-mode',
    kind: 'refine',
    path: ['guidance'],
    reason: '`guidance` 不能是空白用 `refine` 查',
    card: 3614,
  },
  {
    id: 'plan-mode',
    plugin: '@nexus/plugin-plan-mode',
    kind: 'refine',
    path: ['guidance'],
    reason: '`guidance` 的上限算 UTF-8 位元組，JSON Schema 的 `maxLength` 算字元',
    card: 3614,
  },
  {
    id: 'present',
    plugin: '@nexus/plugin-present',
    kind: 'custom',
    path: ['maxFiles'],
    reason: '`maxFiles` 用 `z.custom` 查正整數，好讓每種壞值回同一句錯誤',
    card: 3614,
  },
];

const lossKey = (kind: ConfigSchemaLossKind, path: readonly string[]): string =>
  `${kind}（${path.length === 0 ? '根' : path.join('.')}）`;

function lossProblems(
  losses: readonly { readonly kind: ConfigSchemaLossKind; readonly path: readonly string[] }[],
  gaps: readonly ConfigFormGap[],
): string[] {
  const unmatched = gaps.map((gap) => lossKey(gap.kind, gap.path));
  const problems: string[] = [];
  for (const loss of losses) {
    const key = lossKey(loss.kind, loss.path);
    const index = unmatched.indexOf(key);
    if (index >= 0) unmatched.splice(index, 1);
    else problems.push(`設定有表單帶不出來的限制 ${key}，不在已知缺口表（CONFIG_FORM_GAPS）`);
  }
  return [
    ...problems,
    ...unmatched.map((key) => `已知缺口 ${key} 已經不在，從 CONFIG_FORM_GAPS 刪掉`),
  ];
}

function fieldProblems(config: z.ZodObject, fields: readonly ConfigField[]): string[] {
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
 * @param id - manifest 的 `id`，對缺口表用。
 * @param config - manifest 的設定 schema。
 * @param fields - 省略就是從 `config` 產生的那一份。
 * @returns 不合格的地方；空陣列即過。
 */
export function configFormProblems(
  id: string,
  config: z.ZodObject,
  fields?: readonly ConfigField[],
): string[] {
  const converted = configToJsonSchema(config);
  return [
    ...lossProblems(
      converted.losses,
      CONFIG_FORM_GAPS.filter((gap) => gap.id === id),
    ),
    ...fieldProblems(config, fields ?? configFields(converted.schema)),
  ];
}
