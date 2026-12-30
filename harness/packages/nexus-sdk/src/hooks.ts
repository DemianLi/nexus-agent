/**
 * `v2` 插件在 handle 與逐條 thread（`ToolThread`）上登記給宿主的接法裡有 schema 的那幾種，各一份輸入輸出的 schema（設計
 * `docs/design/plugin-contract-and-kernel.md` 14.2 第 4 項）。manifest 的 `hooks` 引用這裡的物件，不另寫一份；新一致性套件
 * （`kernel-conformance.ts` 的 `hooks-schema`）拿它驗插件實際交出的值。
 *
 * hook 是插件登記給宿主的回呼（宿主在對話的某個點叫它）或值（閘門規則、字串的提示詞段）；行程內事件是 manifest `subscribes`
 * 列的名字，同樣要在 `hooks` 宣告。
 *
 * | 名字 | 插件從哪裡接 |
 * | --- | --- |
 * | `agentLoop/preStep` | `agentLoop.preStep()` |
 * | `thread:agent/pre-step`、`thread:tools/execute` | `ToolThread.on()` |
 * | `thread:section`、`thread:admit` | `ToolThread.section()`、`ToolThread.admit()` |
 * | `thread:round` | `ToolThread.round()` |
 * | `tools:gate`、`thread:gate` | `ToolRegistry.gate()`、`ToolThread.gate()` |
 * | `tools:onResult` | `ToolRegistry.onResult()` |
 * | `tools:gateRules` | `ToolRegistry.gateRules()`、`ToolThread.gateRules()` |
 * | `tools/pre-execute`、`tools/execute`、`tools/result`、`agent/turn-stopping` | `events.on()` |
 *
 * 輸入是回呼收到的引數序列（`tools:gateRules` 沒有回呼，是空序列），輸出是回傳值 await 之後的樣子。輸入只描述回呼讀得到的格子，
 * 多的鍵放行；插件自己造的物件（注入的訊息、決定、閘門規則）一律嚴格，多一個鍵就不合。
 *
 * @module
 */

import { z } from 'zod';

/** 一種接法的輸入與輸出。 */
export interface HookContract {
  /** 回呼收到的引數序列。 */
  readonly input: z.ZodType;
  /** 回傳值 await 之後的樣子；`tools:gateRules` 與字串的提示詞段是登記時交的那個值。 */
  readonly output: z.ZodType;
}

/** 不交值的接法的輸出：只能是 `undefined`。套件據此分辨「要量到一個值」與「只量沒回東西」。 */
export const NO_VALUE: z.ZodType = z.void();

/** 把推導出來的型別每一層都改成唯讀，對齊對外的公開型別。 */
export type ReadonlyDeep<T> = T extends readonly (infer U)[]
  ? readonly ReadonlyDeep<U>[]
  : T extends object
    ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> }
    : T;

declare const toolExecuteOutcome: unique symbol;

/**
 * `thread:tools/execute` 的 `next()` 交回的結果。**不透明**：監聽者只能把 `next()` 交回的那一份原樣交出去，
 * 造不出、也換不了一個結果。執行期只驗交回的是不是 `next()` 交出去的那一個（同一個參照），不驗形狀。
 */
export interface ToolExecuteOutcome {
  readonly [toolExecuteOutcome]: never;
}

const isObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const object = z.custom<object>(isObject, '要是物件');
const callable = z.custom<(...args: never[]) => unknown>(
  (value) => typeof value === 'function',
  '要是函式',
);
const signal = z.instanceof(AbortSignal);

const toolCall = z.looseObject({
  name: z.string(),
  callId: z.string(),
  args: z.unknown(),
  thread: z.string().optional(),
});

const injectionSource = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('plugin'),
    plugin: z.string(),
    form: z.literal('instructions').optional(),
  }),
  z.strictObject({
    kind: z.literal('skill-invocation'),
    name: z.string().min(1),
    form: z.literal('instructions'),
  }),
]);

const gateMatch = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('names'), names: z.array(z.string()) }),
  z.strictObject({ kind: z.literal('prefix'), prefix: z.string() }),
  z.strictObject({ kind: z.literal('owner'), owner: z.string() }),
  z.strictObject({ kind: z.literal('any') }),
]);

const reasonPart = z.union([
  z.string(),
  z.strictObject({ slot: z.enum(['name', 'after-prefix']) }),
]);

const gateRule = z.discriminatedUnion('decision', [
  z.strictObject({ match: gateMatch, decision: z.literal('pass') }),
  z.strictObject({
    match: gateMatch,
    decision: z.enum(['ask', 'deny']),
    reason: z.array(reasonPart),
  }),
]);

/**
 * 一條閘門規則比哪些呼叫（`2.12.0` 起）。比的是工具名與登記那個工具的插件（`owner`），不看參數。型別由 `gateMatch` 推導（唯讀）。
 */
export type ToolGateMatch = ReadonlyDeep<z.output<typeof gateMatch>>;

/**
 * 理由裡的一段：字面文字，或代進這次呼叫的工具名（`name`）、工具名扣掉比對到的前綴（`after-prefix`，只有 `prefix` 比對能用）。
 * 型別由 `reasonPart` 推導（唯讀）。
 */
export type ToolGateReasonPart = ReadonlyDeep<z.output<typeof reasonPart>>;

/**
 * 一條閘門規則（`2.12.0` 起）。`pass` 是這位閘門不表態、交給下一位；規則沒有 `allow`，所以不能讓結果更寬。
 * 型別由 `gateRule` 推導（唯讀）。
 */
export type ToolGateRule = ReadonlyDeep<z.output<typeof gateRule>>;

const gateRuleSet = z.strictObject({
  rules: z.array(gateRule),
  tightenOnly: z.boolean().optional(),
});

/**
 * 一位宣告式的核准閘門（`2.12.0` 起）：一組有序的規則，第一條比到的決定這一位的答案，都沒比到等於 `pass`。登記的是資料，不是函式。
 * `tightenOnly` 為 `true` 時這一位不短路後面的閘門：後面照跑，兩邊取較嚴的（deny > ask > allow），一樣嚴取後面的；
 * 組合模式的葉子登記的一律是 `true`。型別由 `gateRuleSet` 推導（唯讀）。
 */
export type ToolGateRuleSet = ReadonlyDeep<z.output<typeof gateRuleSet>>;

const gateListener = {
  input: z.tuple([
    z.looseObject({
      name: z.string(),
      args: z.record(z.string(), z.unknown()),
      callId: z.string().optional(),
    }),
    callable,
  ]),
  output: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('allow') }),
    z.strictObject({ kind: z.literal('deny'), reason: z.string() }),
    z.strictObject({ kind: z.literal('ask'), reason: z.string().optional() }),
  ]),
};

const toolResult = z.looseObject({
  kind: z.enum(['message', 'command']),
  isError: z.boolean(),
});

/** 有 schema 的接法的輸入輸出。鍵就是 manifest `hooks` 的鍵。 */
export const HOOKS = {
  'agentLoop/preStep': {
    input: z.tuple([
      z.array(object),
      z.looseObject({
        configurable: z.unknown(),
        signal: signal.optional(),
        contextWindow: z.number().int().positive().optional(),
      }),
    ]),
    output: z
      .array(
        z.strictObject({
          content: z.string(),
          additionalKwargs: z.record(z.string(), z.unknown()).optional(),
          source: injectionSource.optional(),
        }),
      )
      .optional(),
  },
  'thread:agent/pre-step': {
    input: z.tuple([
      z.looseObject({
        threadId: z.string().optional(),
        step: z.number().int().nonnegative(),
        signal,
      }),
    ]),
    output: NO_VALUE,
  },
  // 交回的是宿主造的不透明值（`ToolExecuteOutcome`），插件造不出來，只能把 `next()` 的那一個交回。
  'thread:tools/execute': {
    input: z.tuple([toolCall, callable]),
    output: z.custom<ToolExecuteOutcome>(),
  },
  'thread:section': {
    input: z.tuple([
      z.looseObject({ call: z.unknown(), agent: z.enum(['root', 'subagent']).optional() }),
    ]),
    output: z.string(),
  },
  'thread:round': {
    input: z.tuple([z.looseObject({ signal, problemWith: callable })]),
    output: z
      .strictObject({
        tools: z.array(object),
        messages: z.array(
          z.strictObject({
            content: z.string(),
            additionalKwargs: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      })
      .optional(),
  },
  'thread:admit': { input: z.tuple([z.string()]), output: z.boolean() },
  'tools:onResult': {
    input: z.tuple([toolCall, z.looseObject({ isError: z.boolean() })]),
    output: NO_VALUE,
  },
  'tools:gate': gateListener,
  'thread:gate': gateListener,
  'tools:gateRules': {
    input: z.tuple([]),
    output: gateRuleSet,
  },
  'tools/pre-execute': {
    input: z.tuple([toolCall, callable]),
    output: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('allow') }),
      z.strictObject({ kind: z.literal('deny'), reason: z.string(), error: object.optional() }),
    ]),
  },
  'tools/execute': { input: z.tuple([toolCall, callable]), output: toolResult },
  'tools/result': {
    input: z.tuple([toolCall, z.looseObject({ isError: z.boolean() })]),
    output: NO_VALUE,
  },
  'agent/turn-stopping': {
    input: z.tuple([
      z.looseObject({
        threadId: z.string().optional(),
        step: z.number().int().nonnegative(),
        signal,
      }),
    ]),
    output: NO_VALUE,
  },
} as const satisfies Readonly<Record<string, HookContract>>;

/** 有 schema 的接法。 */
export type HookName = keyof typeof HOOKS;

/**
 * 每種接法擋不擋得住、藏不藏得掉工具呼叫。宣告了任一種 `true` 的插件，它那一列裝不上時對話不開
 * （少了它，原本擋住的呼叫會放行）。
 */
export const HOOK_RESTRICTS = {
  'agentLoop/preStep': false,
  'thread:agent/pre-step': false,
  'thread:tools/execute': true,
  'thread:section': false,
  'thread:round': false,
  'thread:admit': true,
  'tools:onResult': false,
  'tools:gate': true,
  'thread:gate': true,
  'tools:gateRules': true,
  'tools/pre-execute': true,
  'tools/execute': true,
  'tools/result': false,
  'agent/turn-stopping': false,
} as const satisfies Readonly<Record<HookName, boolean>>;

/** 這份 manifest 有沒有宣告擋得住或藏得掉工具呼叫的接法。 */
export function restrictsTools(manifest: { readonly hooks?: object } | undefined): boolean {
  return Object.keys(manifest?.hooks ?? {}).some(
    (name) => HOOK_RESTRICTS[name as HookName] === true,
  );
}

/** 某個接法的輸出，由 `HOOKS` 推導。 */
export type HookOutput<N extends HookName> = z.output<(typeof HOOKS)[N]['output']>;

/** 挑出一顆插件用到的那幾種，直接放進 manifest 的 `hooks`。 */
export function defineHooks<const N extends HookName>(
  ...names: N[]
): { readonly [K in N]: (typeof HOOKS)[K] } {
  return Object.fromEntries(names.map((name) => [name, HOOKS[name]])) as {
    readonly [K in N]: (typeof HOOKS)[K];
  };
}
