/**
 * 一致性套件的 `hooks-schema` 格（`kernel-conformance.ts`，14.2 第 4 項）：攔下插件經 handle 與逐條 thread 的接法交給宿主的回呼與值，
 * 拿樣本輸入叫每個回呼，照 manifest `hooks` 的 schema 驗輸入與插件實際交出的值。接法的名字與 schema 見 `@nexus/sdk` 的 `hooks.ts`。
 *
 * 紅的情況：登記了 manifest 沒宣告的接法；宣告了而沒量到值（沒登記、沒有樣本、回呼只回空）；宣告的 schema 不是 SDK 的那一份；
 * `subscribes` 的事件沒在 `hooks`；樣本不合輸入；交出的值不合輸出。
 *
 * **攔得到的只有這些**：`agentLoop.preStep`、`events.on`、`tools` 的 `onResult`、`gate`、`gateRules`、`threadSource`，以及
 * `ToolThread` 的 `on`、`section`、`admit`、`gate`、`gateRules`。工具本體、命令、投影、會話參與者與服務呼叫不歸這一格。
 *
 * @module
 */

import { HOOKS, NO_VALUE } from '@nexus/sdk';
import type { HookContract, Manifest } from '@nexus/sdk';

import type { HandleFactory } from './kernel-leaf.js';

/** 套件叫回呼要用的東西，由 target 的 `bindings()` 一起交。 */
export interface HookFixtures {
  /** 鍵是接法的名字，每一項是一次呼叫的引數序列。要讓回呼交得出值。 */
  readonly samples?: Readonly<Record<string, readonly (readonly unknown[])[]>>;
  /** 逐條 thread 的來源用 `thread.services.get()` 拿得到的東西。 */
  readonly threadServices?: Readonly<Record<string, unknown>>;
  /** 有給就拿它叫來源經 `thread.join()` 登記的參與者。 */
  readonly threadSubject?: unknown;
}

type Callback = (...args: readonly unknown[]) => unknown;

type Seen =
  | { readonly name: string; readonly callback: Callback }
  | { readonly name: string; readonly value: unknown };

type ThreadSource = (thread: unknown) => unknown;

export interface HookRecorder {
  readonly handles: Readonly<Record<string, HandleFactory>>;
  /**
   * 叫過每一個逐條 thread 的來源、每一個回呼，驗交出的值；最後跑來源交的 `onDispose`。
   *
   * @returns 不合格的地方；空陣列是全過。
   */
  verify(manifest: Manifest, fixtures: HookFixtures): Promise<string[]>;
}

const noop = (): void => undefined;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isValue(value: unknown): boolean {
  if (value === undefined || value === '') return false;
  return !(Array.isArray(value) && value.length === 0);
}

type Methods = Record<string, (...args: never[]) => unknown>;

/** 只換 handle 本來就有的方法：插件拿「方法在不在」分辨宿主支不支援。 */
function intercept(handle: unknown, taps: Readonly<Record<string, Callback>>): unknown {
  const original = handle as Methods;
  const tapped: Record<string, unknown> = { ...original };
  for (const [method, tap] of Object.entries(taps)) {
    if (typeof original[method] !== 'function') continue;
    tapped[method] = (...args: never[]) => {
      tap(...args);
      return original[method]?.(...args);
    };
  }
  return tapped;
}

export function recordHooks(handles: Readonly<Record<string, HandleFactory>>): HookRecorder {
  const seen: Seen[] = [];
  const sources: ThreadSource[] = [];
  const callback = (name: string, fn: unknown): void => {
    seen.push({ name, callback: fn as Callback });
  };
  const value = (name: string, given: unknown): void => {
    seen.push({ name, value: given });
  };

  const taps: Readonly<Record<string, Readonly<Record<string, Callback>>>> = {
    agentLoop: { preStep: (_name, listener) => callback('agentLoop/preStep', listener) },
    events: { on: (name, listener) => callback(String(name), listener) },
    tools: {
      onResult: (listener) => callback('tools:onResult', listener),
      gate: (listener) => callback('tools:gate', listener),
      gateRules: (rules) => value('tools:gateRules', rules),
      threadSource: (source) => {
        sources.push(source as ThreadSource);
      },
    },
  };
  const wrapped = Object.fromEntries(
    Object.entries(handles).map(([token, factory]): [string, HandleFactory] => {
      const tap = taps[token];
      return [
        token,
        tap === undefined ? factory : (scope) => intercept(factory(scope), tap) as never,
      ];
    }),
  );

  async function openThread(
    source: ThreadSource,
    fixtures: HookFixtures,
    disposers: (() => unknown)[],
  ): Promise<void> {
    await source({
      services: { get: (name: string) => fixtures.threadServices?.[name] },
      register: () => noop,
      gate: (listener: unknown) => {
        callback('thread:gate', listener);
        return noop;
      },
      gateRules: (rules: unknown) => {
        value('tools:gateRules', rules);
        return noop;
      },
      admit: (admission: { admits(name: string): unknown }) => {
        callback('thread:admit', (name: unknown) => admission.admits(name as string));
        return noop;
      },
      section: (section: { text: unknown }) => {
        if (typeof section.text === 'function') callback('thread:section', section.text);
        else value('thread:section', section.text);
        return noop;
      },
      on: (event: string, listener: unknown) => {
        callback(`thread:${event}`, listener);
        return noop;
      },
      join: (participant: (subject: unknown) => unknown) => {
        if (fixtures.threadSubject !== undefined) participant(fixtures.threadSubject);
        return noop;
      },
      provide: () => noop,
      onDispose: (dispose: () => unknown) => disposers.push(dispose),
      logger: { warn: noop },
      shared: {},
    });
  }

  async function verify(manifest: Manifest, fixtures: HookFixtures): Promise<string[]> {
    const problems: string[] = [];
    const declared: Readonly<Record<string, HookContract>> = manifest.hooks ?? {};
    const known: Readonly<Record<string, HookContract>> = HOOKS;
    for (const [name, contract] of Object.entries(declared)) {
      if (contract !== known[name]) {
        problems.push(`manifest.hooks 的 ${name} 不是 @nexus/sdk 的 HOOKS 那一份`);
      }
    }
    for (const name of manifest.subscribes ?? []) {
      if (declared[name] === undefined)
        problems.push(`訂閱的事件 ${name} 沒在 manifest.hooks 宣告`);
    }

    const disposers: (() => unknown)[] = [];
    const registered = new Set<string>();
    // 值不合、樣本不合或回呼拋錯的也算量過：那幾條已經報了，不再補一句「沒量到值」。
    const measured = new Set<string>();
    try {
      for (const source of sources) {
        await openThread(source, fixtures, disposers).catch((error: unknown) => {
          problems.push(`逐條 thread 的來源拋錯：${messageOf(error)}`);
        });
      }
      for (const entry of [...seen]) {
        const { name } = entry;
        registered.add(name);
        const contract = declared[name];
        if (contract === undefined) {
          problems.push(`接了 manifest.hooks 沒宣告的 ${name}`);
          continue;
        }
        const check = (given: unknown): void => {
          const parsed = contract.output.safeParse(given);
          if (!parsed.success) {
            problems.push(`${name} 交出的值不合輸出 schema：${parsed.error.message}`);
            measured.add(name);
          } else if (contract.output === NO_VALUE || isValue(given)) {
            measured.add(name);
          }
        };
        if ('value' in entry) {
          check(entry.value);
          continue;
        }
        for (const args of fixtures.samples?.[name] ?? []) {
          const input = contract.input.safeParse([...args]);
          if (!input.success) {
            problems.push(`${name} 的樣本不合輸入 schema：${input.error.message}`);
            measured.add(name);
            continue;
          }
          try {
            check(await entry.callback(...args));
          } catch (error) {
            problems.push(`${name} 的回呼拋錯：${messageOf(error)}`);
            measured.add(name);
          }
        }
      }
    } finally {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    }
    for (const name of Object.keys(declared)) {
      if (!registered.has(name)) problems.push(`宣告了 ${name} 卻沒有接`);
      else if (!measured.has(name)) {
        problems.push(`宣告了 ${name} 卻沒量到值：要有樣本讓回呼交出值`);
      }
    }
    return problems;
  }

  return { handles: wrapped, verify };
}
