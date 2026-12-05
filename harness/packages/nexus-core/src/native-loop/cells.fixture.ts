/**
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

export function countedModelCallStep(
  actual: typeof ModelCallStepModule,
  record: { readonly counts: Map<string, Count>; readonly entered?: string[] },
): typeof ModelCallStepModule {
  const viaNative = new AsyncLocalStorage<true>();
  const sideOfRequest = (request: unknown): Side => sideOf((request as { state?: unknown }).state);
  const withModelCallStep: typeof actual.withModelCallStep = (step, build) => {
    let name = '';
    const middleware = actual.withModelCallStep((request, next) => {
      const key = `${name} › ${sideOfRequest(request)}`;
      const entry = record.counts.get(key) ?? { native: 0, hook: 0 };
      record.counts.set(key, entry);
      record.entered?.push(`${sideOfRequest(request)} › ${name}`);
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

type CellName = string;
type Side = string;
export type SideCounts<V extends string> = Map<CellName, Map<Side, Record<V, number>>>;

export const sideOf = (holder: unknown): Side =>
  (holder as { messages?: readonly BaseMessage[] } | null)?.messages?.[0]?.text ?? '';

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

export const countsOn = <V extends string>(counts: SideCounts<V>, side: string) =>
  Object.fromEntries(
    [...counts]
      .filter(([, bySide]) => bySide.has(side))
      .map(([cell, bySide]) => [cell, bySide.get(side)]),
  );
