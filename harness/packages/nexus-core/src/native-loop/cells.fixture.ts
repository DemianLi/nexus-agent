/**
 * 「格計數」測試放進 `vi.mock` 工廠的夾具。
 *
 * 工廠裡用 `await import` 拿這一檔，所以這裡在執行期**不能 import 被 mock 的 `*-step.js`，也不能 import 任何連到它們的模組**
 * （例如 `assembleAgent`），否則 mock 工廠會繞回自己；那些模組只能 `import type`。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';

import type * as ModelCallStepModule from '../model-call-step.js';

export type Via = 'native' | 'hook';
export type Count = Record<Via, number>;

const usage = { input_tokens: 3, output_tokens: 4, total_tokens: 7 };
export const reply = (fields: ConstructorParameters<typeof AIMessage>[0] & object) =>
  new AIMessage({ ...fields, usage_metadata: usage });

/**
 * model-call-step 的替身：登記的每一步包一個計數，`wrapModelCallFromStep` 那條路再包一層 `AsyncLocalStorage`，分得出兩條路。
 *
 * @param actual - 真的那一份模組。
 * @param record - `counts` 的鍵是 `格名 › 哪一邊`；`entered` 給了就照先後記 `哪一邊 › 格名`。
 */
export function countedModelCallStep(
  actual: typeof ModelCallStepModule,
  record: { readonly counts: Map<string, Count>; readonly entered?: string[] },
): typeof ModelCallStepModule {
  const viaNative = new AsyncLocalStorage<true>();
  const sideOf = (request: unknown): string =>
    (request as { state?: { messages?: readonly BaseMessage[] } }).state?.messages?.[0]?.text ?? '';
  const withModelCallStep: typeof actual.withModelCallStep = (step, build) => {
    let name = '';
    const middleware = actual.withModelCallStep((request, next) => {
      const key = `${name} › ${sideOf(request)}`;
      const entry = record.counts.get(key) ?? { native: 0, hook: 0 };
      record.counts.set(key, entry);
      record.entered?.push(`${sideOf(request)} › ${name}`);
      entry[(viaNative.getStore() === true ? 'native' : 'hook') satisfies Via] += 1;
      return step(request, (inner) => viaNative.exit(() => next(inner)));
    }, build);
    name = String((middleware as { name?: unknown }).name);
    return middleware;
  };
  const wrapModelCallFromStep = ((step: ModelCallStepModule.ModelCallStep) => {
    const wrap = actual.wrapModelCallFromStep(step);
    return (request: object, handler: (request: object) => unknown) =>
      viaNative.run(true, () => wrap(request, handler));
  }) as typeof actual.wrapModelCallFromStep;
  return { ...actual, withModelCallStep, wrapModelCallFromStep };
}

/** `格 → 哪一邊 → 兩條路各幾次`。 */
export type SideCounts<V extends string> = Map<string, Map<string, Record<V, number>>>;

/** state 或請求上第一則訊息的字：root 是人打的那句，子代理是委派的描述。 */
export const firstText = (holder: unknown): string =>
  (holder as { messages?: readonly BaseMessage[] } | null)?.messages?.[0]?.text ?? '';

/**
 * 把 `cell` 在 `side` 那一邊的 `via` 加一。
 *
 * @param zero - 這一邊第一次被叫時的起始值，兩條路都要有。
 */
export function bumpSide<V extends string>(
  counts: SideCounts<V>,
  cell: string,
  side: string,
  via: V,
  zero: Record<V, number>,
): void {
  let bySide = counts.get(cell);
  if (bySide === undefined) counts.set(cell, (bySide = new Map()));
  const entry = bySide.get(side) ?? zero;
  entry[via] += 1;
  bySide.set(side, entry);
}

/** 這一邊每一格的次數。 */
export const countsOn = <V extends string>(counts: SideCounts<V>, side: string) =>
  Object.fromEntries(
    [...counts]
      .filter(([, bySide]) => bySide.has(side))
      .map(([cell, bySide]) => [cell, bySide.get(side)]),
  );
