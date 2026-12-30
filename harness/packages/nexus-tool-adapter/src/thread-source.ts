/**
 * 宿主這一側的 `tools.threadSource`（#2533）：組一條 thread 時，照樹上那一列登記的順序叫它的每個來源，交給它這條 thread 的
 * {@link ToolThread}。宿主（harness 的 `plugin-config.ts`）與插件自己的測試用的是這同一份。
 *
 * 這裡只有橋接本身。哪些宿主服務授權給哪顆插件是宿主的政策，在宿主（harness 的 `thread-service-grants.ts`），
 * 傳進來的 `services` 是宿主已經授權過的。
 *
 * 在呼叫端那一列（`NexusPlugin`）的 `apply` 裡被 await，所以來源 reject 走的是那一列 `apply` 拋錯的同一條路：預設模式整次組裝失敗、`perEntry`
 * 模式那一列掉了，訊息帶的是那一列的 origin。差別只有一處：這一列每個來源已登記的 `onDispose`（含先前已 resolve 的）會先照反序跑完，
 * 再原樣拋出原本的錯誤。
 *
 * @module
 */

import { HumanMessage } from '@langchain/core/messages';
import type { StructuredTool } from '@langchain/core/tools';
import {
  addedTools,
  admittedTools,
  createHookStepMiddleware,
  createToolListStepMiddleware,
  placeOutsideDefaults,
  sourceKwargs,
  toLoggedMessage,
  turnCancelSignalOf,
  WORKSPACE_CAPABILITY,
  withToolCallStep,
  withToolListStep,
  wrapModelCallWith,
  wrapToolCallWith,
} from '@nexus/core';
import type {
  Disposer,
  Events,
  NexusPlugin,
  RegisterOptions,
  ToolCallStep,
  ToolListStep,
} from '@nexus/core';
import { langChainToolOf } from './index.js';
import type {
  NexusTool,
  ToolExecuteListener,
  ToolExecuteOutcome,
  ToolPreStepListener,
  ToolRound,
  ToolRoundListener,
  ToolThread,
  ToolThreadSource,
} from '@nexus/tools';

type Registry = Parameters<NexusPlugin<unknown>['apply']>[0];

/** 折進一條 thread 的一個來源：來源本身，與它宣告、宿主授權過的服務名。 */
export interface FoldedThreadSource {
  readonly threadSource: ToolThreadSource;
  readonly services: readonly string[];
}

/** 叫來源的那一列。 */
export interface ThreadSourceOwner {
  /** 呼叫端給的列名：錯誤訊息與 `admit` 的預設名字用它；宿主給的是解析後的 origin id。 */
  readonly id: string;
  /** 那一列的模組命名空間：`shared` 以它為鍵，同一顆插件的各列拿到同一份。 */
  readonly module: object;
}

/** 外層鍵是這條 thread 的 registry（一次組裝一份、各列共用），內層鍵是模組命名空間。 */
const sharedByThread = new WeakMap<object, WeakMap<object, object>>();

function sharedOf(registry: Registry, module: object): object {
  let byModule = sharedByThread.get(registry);
  if (byModule === undefined) {
    byModule = new WeakMap();
    sharedByThread.set(registry, byModule);
  }
  let shared = byModule.get(module);
  if (shared === undefined) {
    shared = {};
    byModule.set(module, shared);
  }
  return shared;
}

const hostInterfaces = new WeakMap<object, Registry>();

/**
 * 宿主給這條 thread 的介面（mcp 的池、宿主列、憑證、沙箱包裝、守衛包裝），經 `consumes`（`provider: host`）宣告的 handle 取，
 * 不經 {@link ToolThread.services}：`thread.services` 只給 `tools.threadSource()` 宣告的名字，這幾個不在其中。
 *
 * @param thread - `runThreadSources` 交給來源的那一條 thread。
 * @param name - 介面名。
 * @returns 那個介面；這條 thread 沒有提供它、或這不是宿主交出去的 thread 是 `undefined`。
 */
export function hostInterfaceOf(thread: object, name: string): unknown {
  return hostInterfaces.get(thread)?.services.get(name);
}

/** 沒有這一輪的中止訊號時給的那一個：永遠不會中止。 */
const NEVER_ABORTED = new AbortController().signal;

/** 一條 thread 上每一位 {@link ToolThread.round} 這一輪補上的工具名，鍵是監聽者的名字。 */
const roundsByThread = new WeakMap<object, Map<string, ReadonlySet<string>>>();

/**
 * 掛一位 {@link ToolThread.round}：一顆只給 root 的 middleware，`beforeAgent` 叫監聽者、記訊息，清單步與執行步讀它交回的那一份。
 *
 * 排在摘要器外面（{@link placeOutsideDefaults}）：補上的工具要算進壓縮的門檻，也要先經過裡面的核准閘門與藏工具的那幾格。`beforeAgent` 每次呼叫只在開頭跑一次，插話與核准後
 * 接著跑都不重跑，所以那一份在一輪之內不變。
 */
function mountRound(registry: Registry, name: string, listener: ToolRoundListener): () => void {
  let rounds = roundsByThread.get(registry);
  if (rounds === undefined) {
    rounds = new Map();
    roundsByThread.set(registry, rounds);
  }
  const byListener = rounds;
  if (byListener.has(name)) throw new Error(`thread.round() 的名字 "${name}" 已經登記過`);
  byListener.set(name, new Set());
  let current = new Map<string, StructuredTool>();
  const problemWith = (tool: NexusTool): string | undefined => {
    const taken =
      registry.tools.resolve(tool.name) !== undefined ||
      [...byListener].some(([owner, names]) => owner !== name && names.has(tool.name));
    if (taken) return `工具 "${tool.name}" 跟這條對話既有的撞名`;
    try {
      langChainToolOf(tool);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const adopt = (tools: ToolRound['tools']): void => {
    const next = new Map<string, StructuredTool>();
    for (const tool of tools) {
      const problem = next.has(tool.name) ? `工具 "${tool.name}" 重複` : problemWith(tool);
      if (problem !== undefined) throw new Error(`"${name}" 補不上工具：${problem}`);
      next.set(tool.name, langChainToolOf(tool) as StructuredTool);
    }
    current = next;
    byListener.set(name, new Set(next.keys()));
  };
  const list: ToolListStep = ({ tools }) =>
    current.size === 0 ? undefined : addedTools(tools, { additions: () => [...current.values()] });
  const call: ToolCallStep = ({ name: called }, next) => {
    const tool = current.get(called);
    return tool === undefined ? next() : next({ tool });
  };
  const middleware = createHookStepMiddleware({
    name,
    beforeAgent: async (_state, runtime) => {
      const { configurable, signal: own } = (runtime ?? {}) as {
        readonly configurable?: unknown;
        readonly signal?: AbortSignal;
      };
      const signals = [turnCancelSignalOf({ configurable }), own].filter(
        (each) => each !== undefined,
      );
      const signal = signals.length === 0 ? NEVER_ABORTED : AbortSignal.any(signals);
      const round = await listener({ signal, problemWith });
      if (round === undefined || signal.aborted) return undefined;
      adopt(round.tools);
      if (round.messages.length === 0) return undefined;
      const source = { kind: 'plugin', plugin: name } as const;
      const found = registry.sessions.forCall({ configurable });
      const messages = round.messages.map(({ content, additionalKwargs }) => {
        const message = new HumanMessage({
          content,
          additional_kwargs: { ...additionalKwargs, ...sourceKwargs(source) },
        });
        // 寫不進去原錯往外拋，這一輪失敗：進了模型歷史的訊息一定要有記錄。
        if (found.kind === 'ok') {
          found.log.append('user/message', { message: toLoggedMessage(message), source });
        }
        return message;
      });
      return { messages };
    },
    wrapModelCall: wrapModelCallWith(list),
    wrapToolCall: wrapToolCallWith(call),
  });
  const undos = [
    registry.tools.adding(() => [...current.keys()]),
    registry.middleware.use(
      placeOutsideDefaults(withToolListStep(withToolCallStep(middleware, call), list)),
      { rootOnly: true },
    ),
    () => {
      byListener.delete(name);
    },
  ];
  return () => {
    for (const undo of undos) undo();
  };
}

/**
 * 依序叫這一列的每個來源。全部 resolve 之後，它們登記的 `onDispose` 才照登記順序交給 `registry.lifecycle`，這條 thread 收掉時反序跑；
 * 交得早的話，後面的來源 reject 時那一列的 rollback 會把它們撤掉，資源就沒人收。
 *
 * @param registry - 這條 thread 的 registry。
 * @param sources - 這一列登記的來源，照登記順序。
 * @param owner - 這一列。
 * @throws 來源拋的錯，原樣。
 */
export async function runThreadSources(
  registry: Registry,
  sources: readonly FoldedThreadSource[],
  owner: ThreadSourceOwner,
): Promise<void> {
  let admissions = 0;
  const disposers: Disposer[] = [];
  for (const { threadSource, services } of sources) {
    let open = true;
    const live = (method: string): void => {
      if (!open) {
        throw new Error(`${owner.id} 的 threadSource 已經 resolve，不能再呼叫 thread.${method}()`);
      }
    };
    const thread: ToolThread = {
      services: {
        get(name) {
          if (!services.includes(name)) {
            throw new Error(
              `${owner.id} 沒有在 tools.threadSource() 宣告要讀宿主服務 ${name}，thread.services.get() 不給`,
            );
          }
          return registry.services.get(name);
        },
      },
      register(tool, options) {
        live('register');
        return registry.tools.register(
          langChainToolOf(tool) as StructuredTool,
          options as RegisterOptions | undefined,
        );
      },
      gate(listener) {
        live('gate');
        return registry.approvals.gate(listener);
      },
      gateRules(set) {
        live('gateRules');
        return registry.approvals.rules(set);
      },
      admit(admission, options) {
        live('admit');
        admissions += 1;
        const name = options?.name ?? `${owner.id}:admit:${String(admissions)}`;
        return registry.middleware.use(
          createToolListStepMiddleware(name, (request) => {
            const admitted = admittedTools(request.tools, admission);
            return admitted.length === request.tools.length ? undefined : admitted;
          }),
        );
      },
      section(section) {
        live('section');
        const { text } = section;
        // 相容層的段 context 是 `ToolThreadSectionContext` 的超集，原樣轉交也編得過，插件會在執行期讀到 `agent` 與 `tools`；
        // 這裡收窄成契約上的 `call` 與 `agent`（`thread-source.test.ts` 釘住）。
        return registry.prompt.section({
          ...section,
          text:
            typeof text === 'function'
              ? ({ call, agent }) =>
                  text({ call, ...(agent !== undefined && { agent: agent.kind }) })
              : text,
        });
      },
      round(name, listener) {
        live('round');
        const undo = mountRound(registry, name, listener);
        // 名字記在註冊表之外：這一列掛不上時註冊表自己回滾，名字要在這裡放掉，同一條 thread 的下一列才登記得了。
        disposers.push(undo);
        return undo;
      },
      on(event: 'tools/execute' | 'agent/pre-step', listener: unknown) {
        live('on');
        if (event === 'agent/pre-step') {
          const preStep = listener as ToolPreStepListener;
          // 內側定了才叫插件：內側的決定是 `reject`、或這一輪已經中止，就不叫；排在外側的監聽者仍可能在它之後擋下這一步。回傳值不往外交：
          // 插件改不了這一步、也擋不下這一輪，`reject` 只開放給宿主自己的監聽者。拋錯照樣往外拋，同 `tools/execute`。
          const bridged: Events['agent/pre-step'] = async (payload, next) => {
            const decision = await next();
            if (decision.kind === 'reject' || payload.signal.aborted) return decision;
            await preStep({
              threadId: payload.threadId,
              step: payload.step,
              signal: payload.signal,
            });
            return decision;
          };
          return registry.events.on('agent/pre-step', bridged);
        }
        if (event !== 'tools/execute')
          throw new TypeError(
            `thread.on() 只收 'tools/execute' 與 'agent/pre-step'，收到 ${String(event)}`,
          );
        const execute = listener as ToolExecuteListener;
        // `ToolExecuteOutcome` 只是型別上的不透明殼，執行期就是管線的結果，原樣往內交、原樣往外交。
        const bridged: Events['tools/execute'] = (exec, next) =>
          execute(
            exec,
            next as unknown as () => Promise<ToolExecuteOutcome>,
          ) as unknown as ReturnType<Events['tools/execute']>;
        return registry.events.on('tools/execute', bridged);
      },
      join(participant) {
        live('join');
        return registry.sessions.join(participant);
      },
      provide(capability) {
        live('provide');
        if (capability !== WORKSPACE_CAPABILITY) {
          throw new TypeError(
            `thread.provide() 只收 '${WORKSPACE_CAPABILITY}'，收到 ${String(capability)}`,
          );
        }
        return registry.capabilities.provide(capability);
      },
      onDispose(dispose) {
        live('onDispose');
        disposers.push(dispose);
      },
      logger: registry.logger.bind(),
      shared: sharedOf(registry, owner.module),
    };
    try {
      hostInterfaces.set(thread, registry);
      await threadSource(thread);
    } catch (error) {
      open = false;
      // 收自己的資源失敗不能蓋掉原本的錯誤：那個才是使用者要修的。
      for (const dispose of disposers.reverse())
        await Promise.resolve()
          .then(dispose)
          .catch(() => {});
      throw error;
    }
    open = false;
  }
  for (const dispose of disposers) registry.lifecycle.onDispose(dispose);
}
