/**
 * 設定表單：把 {@link configToJsonSchema} 的 JSON Schema 攤成欄位清單（設計 `docs/design/plugin-contract-and-kernel.md`
 * 第 12 節的 C6）。只是表單的描述，沒有畫面。
 *
 * 只列頂層欄位；物件與聯集只記型別，不展開。
 *
 * @module
 */

import type { JsonSchemaDocument } from './config-schema.js';

export interface ConfigField {
  readonly name: string;
  /** JSON Schema 的型別；聯集用 `|` 接起來，講不出來的是 `unknown`。 */
  readonly type: string;
  /** 沒有預設值的欄位沒有這個鍵。 */
  readonly default?: unknown;
  readonly description?: string;
  readonly required: boolean;
}

function typeOf(schema: JsonSchemaDocument): string {
  const type = schema['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.join('|');
  const branches = schema['oneOf'] ?? schema['anyOf'];
  if (Array.isArray(branches)) {
    return [...new Set((branches as JsonSchemaDocument[]).map(typeOf))].join('|');
  }
  return 'unknown';
}

/**
 * @param schema - `configToJsonSchema(…).schema`；沒宣告設定的是 `undefined`。
 * @returns 每個頂層屬性一欄，順序照 schema；沒有 schema 就是空的。
 */
export function configFields(schema: JsonSchemaDocument | undefined): readonly ConfigField[] {
  const properties = (schema?.['properties'] ?? {}) as Record<string, JsonSchemaDocument>;
  const required = new Set((schema?.['required'] ?? []) as string[]);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    type: typeOf(property),
    ...(Object.hasOwn(property, 'default') && { default: property['default'] }),
    ...(typeof property['description'] === 'string' && { description: property['description'] }),
    required: required.has(name),
  }));
}
