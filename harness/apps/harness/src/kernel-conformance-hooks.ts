import { HOOKS, NO_VALUE } from '@nexus/sdk';
import type { HookContract, HookName, HookOutput, Manifest } from '@nexus/sdk';

import { errorMessage } from './error-message.js';
import type { HandleFactory } from './kernel-leaf.js';

/** 套件叫回呼要用的東西，由 target 的 `bindings()` 一起交。 */
export interface HookFixtures {
  /** 鍵是接法的名字，每一項是一次呼叫的引數序列。輸出不是 `NO_VALUE` 的接法，樣本要讓回呼交得出值。 */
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
  verify(manifest: Manifest, fixtures: HookFixtures): Promise<string[]>;
}

const noop = (): void => undefined;

/** 輸出是宿主造的不透明值、只能把 `next()` 交出的那一個交回的接法：執行期驗同一個參照，不驗形狀。 */
const OPAQUE_FROM_NEXT: ReadonlySet<HookName> = new Set<HookName>(['thread:tools/execute']);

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
  const callback = (name: HookName, fn: unknown): void => {
    seen.push({ name, callback: fn as Callback });
  };
  /** 事件名由插件給，可以是 `HOOKS` 沒有的名字：沒宣告的由 `verify` 指名。 */
  const callbackNamedByPlugin = (name: string, fn: unknown): void => {
    seen.push({ name, callback: fn as Callback });
  };
  const value = <N extends HookName>(name: N, given: HookOutput<N>): void => {
    seen.push({ name, value: given });
  };

  const taps: Readonly<Record<string, Readonly<Record<string, Callback>>>> = {
    agentLoop: { preStep: (_name, listener) => callback('agentLoop/preStep', listener) },
    events: { on: (name, listener) => callbackNamedByPlugin(String(name), listener) },
    tools: {
      onResult: (listener) => callback('tools:onResult', listener),
      gate: (listener) => callback('tools:gate', listener),
      gateRules: (rules) => value('tools:gateRules', rules as HookOutput<'tools:gateRules'>),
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
      gateRules: (given: unknown) => {
        const rules: unknown = typeof given === 'function' ? (given as () => unknown)() : given;
        value('tools:gateRules', rules as HookOutput<'tools:gateRules'>);
        return noop;
      },
      admit: (admission: { admits(name: string): unknown }) => {
        callback('thread:admit', (name: unknown) => admission.admits(name as string));
        return noop;
      },
      section: (section: { text: unknown }) => {
        if (typeof section.text === 'function') callback('thread:section', section.text);
        else value('thread:section', section.text as string);
        return noop;
      },
      round: (_name: string, listener: unknown) => {
        callback('thread:round', listener);
        return noop;
      },
      on: (event: string, listener: unknown) => {
        callbackNamedByPlugin(`thread:${event}`, listener);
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
    const accounted = new Set<string>();
    try {
      for (const source of sources) {
        await openThread(source, fixtures, disposers).catch((error: unknown) => {
          problems.push(`逐條 thread 的來源拋錯：${errorMessage(error)}`);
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
        const fromNext = OPAQUE_FROM_NEXT.has(name as HookName);
        const check = (given: unknown, outcomes: ReadonlySet<unknown>): void => {
          if (fromNext && !outcomes.has(given)) {
            problems.push(`${name} 交回的不是 next() 交出去的那一個`);
            accounted.add(name);
            return;
          }
          const parsed = contract.output.safeParse(given);
          if (!parsed.success) {
            problems.push(`${name} 交出的值不合輸出 schema：${parsed.error.message}`);
            accounted.add(name);
          } else if (contract.output === NO_VALUE || isValue(given)) {
            accounted.add(name);
          }
        };
        if ('value' in entry) {
          check(entry.value, new Set());
          continue;
        }
        for (const args of fixtures.samples?.[name] ?? []) {
          const input = contract.input.safeParse([...args]);
          if (!input.success) {
            problems.push(`${name} 的樣本不合輸入 schema：${input.error.message}`);
            accounted.add(name);
            continue;
          }
          const outcomes = new Set<unknown>();
          try {
            const given = fromNext
              ? args.map((arg, index) =>
                  index === 1 && typeof arg === 'function'
                    ? async (...rest: unknown[]) => {
                        const outcome: unknown = await (arg as Callback)(...rest);
                        outcomes.add(outcome);
                        return outcome;
                      }
                    : arg,
                )
              : args;
            check(await entry.callback(...given), outcomes);
          } catch (error) {
            problems.push(`${name} 的回呼拋錯：${errorMessage(error)}`);
            accounted.add(name);
          }
        }
      }
    } finally {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    }
    for (const name of Object.keys(declared)) {
      if (!registered.has(name)) problems.push(`宣告了 ${name} 卻沒有接`);
      else if (!accounted.has(name)) {
        problems.push(`宣告了 ${name} 卻沒量到值：要有樣本讓回呼交出值`);
      }
    }
    return problems;
  }

  return { handles: wrapped, verify };
}
