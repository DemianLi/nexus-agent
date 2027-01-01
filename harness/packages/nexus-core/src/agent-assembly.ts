/**
 * 自有的 agent 組裝點——**取代 `deepagents` 的 `createDeepAgent`**。
 *
 * ## 為什麼要有這個檔
 *
 * `createDeepAgent` 只是疊在 `langchain` 的 `createAgent` 上的一層 middleware 組裝，
 * 而它在我們這側做的事裡，有一半是我們一直在擋的：
 *
 * - **按模型改寫組裝**（harness profile）：拿掉工具、改工具描述、加 middleware、換系統提示詞。
 *   `fold` 看不到它，所以組裝點要另寫一道「宣告」檢查（舊的 `harness-profile.ts`）。**自己組就沒有
 *   這回事**：模型字串不再影響組成，那整套宣告機制跟著拿掉。
 * - **一次性子代理與背景子代理是兩條路**：背景那條早就繞過基座自編（`subagent-graph.ts`），
 *   並自己抄了一份「預設疊」。這裡把預設疊抽成一個函式，兩條路共用。
 *
 * ## 還走基座的東西
 *
 * 檔案工具、摘要、`task` 子代理、skills／memory 的 middleware
 * 都還是呼叫 `deepagents` 匯出的建構函式，**這個檔只換「怎麼把它們疊起來」**；例外是 native 下宣告式的前景子代理：這個檔用
 * `createNativeAgent` 把它編成 `runnable`，交給基座的 `task` 照樣 `invoke`。
 * skills 與 memory 各包了一層：掃描與讀檔仍是基座的 `beforeAgent`，接進系統訊息的文字由 nexus 渲染
 * （`./skills-middleware.ts`、`./memory-middleware.ts`，[#440](https://github.com/DemianLi/nexus-agent/issues/440)、
 * [#2414](https://github.com/DemianLi/nexus-agent/issues/2414)）。
 *
 * **`read_file` 的描述不是基座的原文**：預設行數與行號格式經 `createFilesystemMiddleware` 的
 * `customToolDescriptions` 換掉，換成什麼由 fold 算好放在 {@link FoldedAgentParams.fileToolDescriptions}（`./fs-tool-descriptions.ts`）。這是跟
 * `createDeepAgent` 的**明文差異**，`assembly-parity.test.ts` 列出差在哪。
 *
 * ## 照抄基座的組裝順序，不是照猜
 *
 * ```text
 * core  = [skills?, 檔案工具, task, 摘要, 補懸空呼叫]
 * tail  = [memory?]
 * 疊    = mergeMiddlewareStack(core, fold 給的 middleware, tail)
 * ```
 *
 * 同名的 fold middleware 原地換掉 core／tail 裡的預設（摘要就是這樣被換成我們的），沒撞名的新 middleware
 * 插在 core 與 tail 之間——**換模型與圖片省略例外，搬到 core 前面**（#1369，見 {@link mergeMiddlewareStack}）。**對照的證據**是 `harness/apps/harness/src/assembly-parity.test.ts`：同一份 fold
 * 產物分別走 `createDeepAgent` 與這裡，middleware 名稱與順序、工具、系統提示、兩邊第一次送給模型的
 * 請求（root 與子代理）要逐位元組相同。
 *
 * ## 不做的事：拒絕，不悄悄少做
 *
 * `createDeepAgent` 還支援 Anthropic／Bedrock 的快取 middleware、`interruptOn`、`responseFormat`、
 * async 子代理（帶 `graphId`）、fork 模式的子代理、`stateSchema`／`contextSchema`／`streamTransformers`。
 * fold 交出的參數不會帶它們，產品路徑也沒有 Anthropic／Bedrock 模型；**遇到就拋並指名**，不要靜靜略過。
 *
 * **放開 Anthropic／Bedrock（或任何用區塊邊界做 `cache_control` 的供應商）之前，要先決定系統訊息的區塊怎麼記。**
 * 日誌的 `request/system` 只記區塊串起來的文字、不記邊界（`request-snapshot.ts`），這是
 * [#1342](https://github.com/DemianLi/nexus-agent/issues/1342) 的決議，**條件就是產品路徑沒有那類供應商**；
 * dsh 的對照是 `SystemMessage.content` 保留 `ContentBlock[]`、`cache_control` 在供應商轉接層才加。
 *
 * @module
 */

import {
  createFilesystemMiddleware,
  createSubAgentMiddleware,
  createSummarizationMiddleware,
} from 'deepagents';
import type { CompiledSubAgent, SubAgent } from 'deepagents';
import { createAgent } from 'langchain';
import type { AgentMiddleware } from 'langchain';

import type { EventDispatcher } from './events.js';
import { nativeMaxTurns, type FoldedAgentParams } from './fold.js';
import { SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME } from './subagent-tool-filter.js';
import { withSubagentTurnLimitReply } from './subagent-turn-limit.js';
import { filesystemToolWhitelist } from './fs-tools-options.js';
import { IMAGE_OFFLOAD_MIDDLEWARE_NAME } from './image-offload.js';
import {
  MODEL_SELECTION_MIDDLEWARE_NAME,
  SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
} from './model-selection.js';
import { adaptLangGraph } from './langgraph-agent.js';
import type { LoopAgent } from './loop-agent.js';
import { createNativeAgent } from './native-loop/agent.js';
import { createPatchToolCallsMiddleware } from './patch-tool-calls.js';
import { HISTORY_FROM_LOG_MIDDLEWARE_NAME } from './history-shadow.js';
import { createMemoryMiddleware } from './memory-middleware.js';
import type { MemoryMiddlewareParts } from './memory-middleware.js';
import { REQUEST_SNAPSHOT_MIDDLEWARE_NAME } from './request-snapshot.js';
import { createSkillsMiddlewareQuietWhenEmpty } from './skills-middleware.js';
import { toolResultEvictionStep } from './tool-result-eviction.js';
import { withToolCallStep, wrapToolCallWith } from './tool-call-step.js';
import { filesystemToolAdmission, filesystemToolListStep } from './filesystem-tool-admission.js';
import { taskToolOverride } from './task-tool-definition.js';
import { toolListCellOf, wrapModelCallWith, withToolListStep } from './tool-list-step.js';
import type { ToolListRequest, ToolListResult, ToolListStep } from './tool-list-step.js';
import { admittedTools, overriddenTools } from './tool-resolution.js';

/** 組裝一個 agent 要的東西：fold 的產物，加上選填的系統提示詞。 */
export interface AssembleAgentParams extends FoldedAgentParams {
  /** 系統提示詞。**原樣**送給模型，沒有基座 base prompt 墊在後面（基座預設本來就不注入）。 */
  systemPrompt?: string;
  /**
   * 不掛子代理中介層：模型看不到 `task`，也沒有它帶進系統提示的那一段（嵌入版設定檔，[#2367](https://github.com/DemianLi/nexus-agent/issues/2367)）。
   * 省略即照常掛。`subagents` 照收，每一項照 `assertSupportedSubagent` 驗，但不要求有 `general-purpose`；沒有人用它。
   */
  withoutSubagents?: boolean;
  /**
   * 誰跑 agent loop：`langgraph`（省略時）是 `createAgent` 編的圖，`native` 是
   * `native-loop/agent.ts`，同一串 middleware 照 `createAgent` 的節點順序跑。
   */
  loop?: AgentLoopKind;
  /** `native` 派發四個 agent 事件用；`langgraph` 不讀。 */
  events?: EventDispatcher;
  /**
   * 每組好一層叫一次，交出那一層實際掛著的工具：root（`scope` 是 `undefined`）一次，每個宣告式子代理各一次。
   * 沒有組出來的層不叫：`withoutSubagents` 的子代理、自帶 `runnable` 的規格。
   */
  onLayerTools?: (scope: string | undefined, layer: LayerTools) => void;
}

/** 組好的一層實際掛著的工具，都是實例。插件的 middleware 自己帶的不在裡面。 */
export interface LayerTools {
  /** 交給那一層的工具清單（fold 的產物）。 */
  readonly tools: readonly { readonly name: string }[];
  /** 基座 middleware 自己帶的，扣掉 backend 做不到的與子代理工具過濾遮掉的。 */
  readonly baseTools: readonly { readonly name: string }[];
}

/** 誰跑 agent loop 的兩個值；`--agent-loop` 的驗證與錯誤訊息照這份列。 */
export const AGENT_LOOP_KINDS = ['langgraph', 'native'] as const;

/** 誰跑 agent loop。 */
export type AgentLoopKind = (typeof AGENT_LOOP_KINDS)[number];

/**
 * 排在**預設疊前面**的那幾顆的名字：換模型（root 一顆、子代理跟隨一顆）與圖片省略。
 *
 * 它們的設計位置是「洋蔥最外面」（`fold.ts` 槽位表的註解）：摘要器、起訖、用量與 plugin middleware 看到的
 * `request.model` 要是這一步選中的那顆，摘要器估算看到的要是省略過的圖。**但槽位表的順序只決定新名字之間的先後**——
 * 摘要器與基座同名、被原地換進預設疊的第三格，新名字一律排在預設疊**後面**，所以摘要器實際在它們外面
 * （門檻按換模型之前那顆算、由那顆生摘要；見 `summarizer-model-swap-order.test.ts`）。要把它們放到摘要器外面，
 * 只能在合併這一步搬，不能靠槽位表。
 *
 * 三條合併路徑（root、一次性子代理、背景圖）都經過 {@link mergeMiddlewareStack}，所以搬移是它的**預設行為**，
 * 不是選項：做成選項只會多出一個會漏接的呼叫點。
 */
const OUTSIDE_DEFAULTS: ReadonlySet<string> = new Set([
  MODEL_SELECTION_MIDDLEWARE_NAME,
  SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
  IMAGE_OFFLOAD_MIDDLEWARE_NAME,
]);

const outsideDefaults = new WeakSet<object>();

/**
 * 標這一顆也排在預設疊前面，同 {@link OUTSIDE_DEFAULTS}。給名字由插件取、但要排在摘要器外面的：在工具清單加東西的那一顆排在裡面的話，
 * 摘要器估不到加上的工具，撐過門檻也不壓縮。
 *
 * @returns 同一個物件。
 */
export function placeOutsideDefaults<M extends object>(middleware: M): M {
  outsideDefaults.add(middleware);
  return middleware;
}

const isOutside = (entry: AgentMiddleware): boolean =>
  OUTSIDE_DEFAULTS.has(entry.name) || outsideDefaults.has(entry);

/**
 * 把記憶渲染那半排到 `historyFromLog` 正前方（沒掛它就排在請求快照前，都沒有就留在讀檔那半後面）。
 *
 * 請求快照在推導之前寫，那一刻系統提示要已經完整，所以渲染那半排在推導與請求快照的外面；讀檔那半留在 tail，`beforeAgent` 的順序由它決定。
 * 渲染那半之後沒有別的系統提示或工具清單 cell，記憶仍是最後一塊（`memory-prompt-order.test.ts` 釘位置）。
 * 讀檔那半被同名的 custom 蓋掉時（`mergeMiddlewareStack` 的規則）渲染那半不加：整顆被換掉就是整顆。
 *
 * @returns 渲染那半插好的新陣列；讀檔那半不在 `merged` 裡就原樣回。
 */
function withMemoryPromptBeforeSnapshot(
  merged: readonly AgentMiddleware[],
  parts: MemoryMiddlewareParts,
): AgentMiddleware[] {
  const hookAt = merged.indexOf(parts.hook);
  if (hookAt < 0) return [...merged];
  const anchors = [HISTORY_FROM_LOG_MIDDLEWARE_NAME, REQUEST_SNAPSHOT_MIDDLEWARE_NAME];
  for (const name of anchors) {
    const at = merged.findIndex((entry) => entry.name === name);
    if (at >= 0) return [...merged.slice(0, at), parts.prompt, ...merged.slice(at)];
  }
  return [...merged.slice(0, hookAt + 1), parts.prompt, ...merged.slice(hookAt + 1)];
}

/**
 * 把 fold 的 middleware 併進預設疊與尾段，**照基座的 `mergeMiddlewareStack`**，加一處偏離。
 *
 * 同名的原地換掉預設（兩段都找）；沒撞名的新 middleware 排在預設與尾段之間，或在
 * `appendNew: false` 時丟掉。
 *
 * **偏離基座的 `mergeMiddlewareStack`（登記，#1369）**：{@link OUTSIDE_DEFAULTS} 那幾個名字與 {@link placeOutsideDefaults} 標的（沒撞名的）排在
 * **預設疊前面**，而不是後面。理由與限制見那個常數。偏離的是基座這個函式，不是 dsh：dsh 沒有這個洋蔥，
 * 它的壓縮在 `agent/pre-step`、早於 `agent/request` 的路由。保持原位的後果是摘要器永遠在換模型外面，
 * 而同名取代這條縫（摘要器的唯一入口）又不能動，所以搬的是它們，不是摘要器。
 *
 * @param defaults - 預設疊。
 * @param tail - 排在最後的尾段。
 * @param options - `appendNew: false` 時沒撞名的 custom 不加進去。
 */
export function mergeMiddlewareStack(
  defaults: readonly AgentMiddleware[],
  custom: readonly AgentMiddleware[],
  tail: readonly AgentMiddleware[] = [],
  options: { readonly appendNew?: boolean } = {},
): AgentMiddleware[] {
  const defaultNames = new Set(defaults.map((entry) => entry.name));
  const tailNames = new Set(tail.map((entry) => entry.name));
  const replaceByName = (
    base: readonly AgentMiddleware[],
    names: ReadonlySet<string>,
  ): AgentMiddleware[] => {
    const replacements = new Map(
      custom.filter((entry) => names.has(entry.name)).map((entry) => [entry.name, entry]),
    );
    // 同名取最後一個：基座用 `Map.set` 覆寫，後給的贏。
    return base.map((entry) => replacements.get(entry.name) ?? entry);
  };
  const novelAll =
    options.appendNew === false
      ? []
      : custom.filter((entry) => !defaultNames.has(entry.name) && !tailNames.has(entry.name));
  // 搬到預設疊前面的那幾顆，彼此維持 custom 給的先後（fold 槽位表：換模型在圖片省略外面）。
  const outside = novelAll.filter(isOutside);
  const novel = novelAll.filter((entry) => !isOutside(entry));
  return [
    ...outside,
    ...replaceByName(defaults, defaultNames),
    ...novel,
    ...replaceByName(tail, tailNames),
  ];
}

/**
 * 交給 `createFilesystemMiddleware` 的選項。**root 與子代理（一次性、背景）三條路只經過這一處**，所以「全開時選項物件沒有 `tools` 這個鍵」
 * 這件事只需要在這裡守一次（[#1605](https://github.com/DemianLi/nexus-agent/issues/1605)，`agent-assembly.test.ts`）：
 * 傳了 `tools`（即使是全集）建出的工具跟不傳相同，`assembly-parity` 與模型看到的工具清單都看不出差別，但基座會改走白名單那條路，
 * 之後基座新增檔案工具，全開的部署要等我們更新名單才拿得到。
 *
 * @param input - 後端、權限、fold 算好的檔案工具描述（`customToolDescriptions`），和 `tool-fs` 設定（決定 `tools` 白名單）。
 * @returns 選項；全開且沒有描述要換時只有 `backend`（與 `permissions`）。
 */
export function filesystemMiddlewareOptions(input: {
  readonly backend: NonNullable<FoldedAgentParams['backend']>;
  readonly permissions?: FoldedAgentParams['permissions'];
  readonly descriptions?: FoldedAgentParams['fileToolDescriptions'];
  readonly fileTools?: FoldedAgentParams['fileTools'];
}): NonNullable<Parameters<typeof createFilesystemMiddleware>[0]> {
  const descriptions = input.descriptions;
  const whitelist = filesystemToolWhitelist(input.fileTools);
  return {
    backend: input.backend,
    ...(input.permissions !== undefined && { permissions: input.permissions }),
    ...(descriptions !== undefined && { customToolDescriptions: descriptions }),
    ...(whitelist !== undefined && { tools: whitelist }),
  };
}

/**
 * 基座的檔案系統那一顆：`wrapToolCall` 換成 core 的 {@link toolResultEvictionStep} 並登記那一步（{@link withToolCallStep}），
 * `wrapModelCall` 先套 core 的 {@link filesystemToolListStep} 再交給基座原本的那一支，並登記這一步（{@link withToolListStep}）；
 * 名字、工具、`beforeAgent` 與洋蔥裡的位置照基座。native 的 root 把這顆的 `beforeAgent` 換成空函式（`native-loop/native-noop-cells.ts`）。
 *
 * @param options - {@link filesystemMiddlewareOptions} 給的選項。
 */
function filesystemMiddleware(
  options: NonNullable<Parameters<typeof createFilesystemMiddleware>[0]>,
): ReturnType<typeof createFilesystemMiddleware> {
  const base = createFilesystemMiddleware(options);
  const inner = base.wrapModelCall;
  if (inner === undefined)
    throw new Error('基座的 FilesystemMiddleware 沒有 wrapModelCall：deepagents 換了形狀');
  const step = filesystemToolListStep(options.backend);
  const eviction = toolResultEvictionStep(options.backend);
  return withToolCallStep(
    withToolListStep(
      {
        ...base,
        wrapModelCall: wrapModelCallWith(step, inner) as unknown as typeof inner,
        wrapToolCall: wrapToolCallWith(eviction) as unknown as typeof base.wrapToolCall,
      },
      step,
      inner,
    ),
    eviction,
  );
}

/**
 * 基座的子代理那一顆：`wrapModelCall` 先套 core 的 {@link taskToolOverride}（模型看到的 `task` 換成 core 逐字造的那一份）再交給
 * 基座原本的那一支，並登記這一步（{@link withToolListStep}）；名字、工具（執行仍是基座的 `task`）與洋蔥裡的位置照基座。
 *
 * 不收 `taskDescription`、`generalPurposeAgent` 固定 `false`：覆寫的定義只照子代理清單造，這兩格會讓基座的 `task` 跟它不一樣。
 *
 */
function subAgentMiddleware(
  options: Omit<
    Parameters<typeof createSubAgentMiddleware>[0],
    'taskDescription' | 'generalPurposeAgent'
  >,
): ReturnType<typeof createSubAgentMiddleware> {
  const created = createSubAgentMiddleware({ ...options, generalPurposeAgent: false });
  const base = created;
  const inner = base.wrapModelCall;
  if (inner === undefined)
    throw new Error('基座的 SubAgentMiddleware 沒有 wrapModelCall：deepagents 換了形狀');
  const override = taskToolOverride(options.subagents ?? []);
  const step: ToolListStep = (request) => {
    const tools = overriddenTools(request.tools, override);
    return tools === request.tools ? undefined : tools;
  };
  return withToolListStep(
    {
      ...base,
      wrapModelCall: wrapModelCallWith(
        step,
        inner as (r: ToolListRequest, h: unknown) => unknown,
      ) as unknown as typeof inner,
    },
    step,
    inner,
  );
}

/**
 * 一個宣告式子代理的預設疊：檔案工具、摘要、補懸空呼叫，規格帶 `skills` 時再加 skills。
 *
 * **一次性子代理（經 `task`）與背景子代理（經 `compileSubagentGraph`）共用這一個函式**；`subagent-graph.test.ts` 的漂移絆索
 * 守兩條路模型看到的一樣。
 *
 * @param context - 後端、全域權限、`tool-fs` 設定（白名單），與 fold 算好的檔案工具描述。
 * @returns 預設疊；呼叫端再用 {@link mergeMiddlewareStack} 併上規格自己帶的。
 */
export function subagentDefaultMiddleware(
  spec: Pick<Exclude<SubAgent, { runnable: unknown }>, 'permissions' | 'skills'>,
  context: Pick<
    FoldedAgentParams,
    | 'backend'
    | 'permissions'
    | 'fileTools'
    | 'fileToolDescriptions'
    | 'patchToolCallsStateFix'
    | 'contextWindowOf'
  >,
): AgentMiddleware[] {
  const backend = context.backend;
  if (backend === undefined) throw new Error('子代理沒有 backend，檔案系統 middleware 建不起來');
  // 規格自己有就用規格的（fold 已把全域的併進去）；基座傳的也是 `input.permissions ?? permissions`，
  // 缺席時它的預設值是空陣列，與不傳等價。
  const permissions = spec.permissions ?? context.permissions;
  const skills = spec.skills ?? [];
  return [
    filesystemMiddleware(
      filesystemMiddlewareOptions({
        backend,
        permissions,
        ...(context.fileToolDescriptions !== undefined && {
          descriptions: context.fileToolDescriptions,
        }),
        fileTools: context.fileTools,
      }),
    ),
    createSummarizationMiddleware({ backend }),
    createPatchToolCallsMiddleware({ stateFix: context.patchToolCallsStateFix !== false }),
    ...(skills.length > 0
      ? [
          createSkillsMiddlewareQuietWhenEmpty(
            { backend, sources: [...skills] },
            context.contextWindowOf,
          ),
        ]
      : []),
  ] as unknown as AgentMiddleware[];
}

/**
 * 基座 middleware 在這一層實際掛著的工具。從組好的疊上讀，不看設定：沒建的、整顆被同名換掉的自然不在。
 *
 * @param defaults - 這一層的預設疊；只有其中還留在 `stack` 上的那幾顆算基座的。
 * @param stack - 併好、真的交給 agent loop 的疊。
 * @param backend - 這一層檔案工具用的 backend。
 */
function mountedBaseTools(
  defaults: readonly AgentMiddleware[],
  stack: readonly AgentMiddleware[],
  backend: NonNullable<FoldedAgentParams['backend']>,
): LayerTools['baseTools'] {
  const carried = defaults
    .filter((entry) => stack.includes(entry))
    .flatMap((entry) => [...(entry.tools ?? [])]);
  const able = admittedTools(carried, filesystemToolAdmission(backend));
  // 工具過濾那一顆的步是同步的（{@link createSubagentToolFilterMiddleware}）；跟模型那一次請求走同一步。
  const filter = stack.find((entry) => entry.name === SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME);
  const step = filter === undefined ? undefined : toolListCellOf(filter)?.step;
  const kept = (step?.({ tools: able }) as ToolListResult) ?? able;
  return kept as LayerTools['baseTools'];
}

/** native 的系統提示詞只收字串；規格帶 `SystemMessage`（`SubAgent` 的型別允許）就當場拋，不靜靜丟掉。 */
export function nativeSystemPrompt(name: string, prompt: string | object): string {
  if (typeof prompt !== 'string') {
    throw new Error(`子代理 "${name}" 的 systemPrompt 不是字串，native agent loop 不收`);
  }
  return prompt;
}

/** 規格帶了這個組裝點不支援的東西時拋。 */
function assertSupportedSubagent(spec: SubAgent): void {
  const record = spec as unknown as Record<string, unknown>;
  if ('graphId' in record) {
    throw new Error(`子代理 "${spec.name}" 是 async 子代理（帶 graphId），自有組裝點不支援`);
  }
  if (record['mode'] === 'fork') {
    throw new Error(`子代理 "${spec.name}" 是 fork 模式，自有組裝點不支援`);
  }
  if ('runnable' in spec) return;
  for (const field of ['interruptOn', 'responseFormat'] as const) {
    if (record[field] !== undefined) {
      throw new Error(
        `子代理 "${spec.name}" 帶了 ${field}，自有組裝點不處理它；fold 交出的規格不該有這一格`,
      );
    }
  }
}

/**
 * 把 fold 的產物組成一個 agent。
 *
 * @param params - fold 的產物，加上選填的系統提示詞。
 * @returns `createAgent` 編好的圖。**呼叫端自己疊 `withConfig`**（迴圈上限、並行上限）——基座
 *   那層 `withConfig({ recursionLimit: 10000 })` 本來就被我們蓋掉，這裡不再放。
 * @throws 沒有模型或 backend、沒有 `general-purpose`、規格帶了不支援的欄位。
 */
export function assembleAgent(params: AssembleAgentParams): LoopAgent {
  const { model, backend, checkpointer, store } = params;
  if (model === undefined) throw new Error('組裝 agent 需要模型：fold 的產物沒有 model');
  if (backend === undefined) throw new Error('組裝 agent 需要 backend：fold 的產物沒有 backend');
  const permissions = params.permissions ?? [];
  const skills = params.skills ?? [];
  const memory = params.memory ?? [];
  const tools = params.tools;
  const systemPrompt = params.systemPrompt ?? '';

  for (const spec of params.subagents) assertSupportedSubagent(spec);
  // 基座只在清單裡沒有 `general-purpose` 時才自己補一個；fold 一律自己補，所以這裡斷言它在，
  // 不照搬基座那段補件（它會讓 profile 的 `generalPurposeSubagent` 設定有作用，我們不要）。
  if (
    params.withoutSubagents !== true &&
    !params.subagents.some((spec) => spec.name === 'general-purpose')
  ) {
    throw new Error(
      'fold 的產物沒有 general-purpose 子代理：fold 一律自己補它，缺了表示 fold 壞了',
    );
  }

  const resolvedSubagents = params.subagents.map((spec) => {
    if ('runnable' in spec) return spec;
    const defaults = subagentDefaultMiddleware(spec, {
      backend,
      permissions,
      ...(params.fileTools !== undefined && { fileTools: params.fileTools }),
      ...(params.fileToolDescriptions !== undefined && {
        fileToolDescriptions: params.fileToolDescriptions,
      }),
      ...(params.patchToolCallsStateFix !== undefined && {
        patchToolCallsStateFix: params.patchToolCallsStateFix,
      }),
      ...(params.contextWindowOf !== undefined && { contextWindowOf: params.contextWindowOf }),
    });
    const stack = mergeMiddlewareStack(defaults, (spec.middleware ?? []) as AgentMiddleware[]);
    const layerTools = spec.tools ?? [];
    if (params.withoutSubagents !== true) {
      params.onLayerTools?.(spec.name, {
        tools: layerTools as LayerTools['tools'],
        baseTools: mountedBaseTools(defaults, stack, backend),
      });
    }
    return { ...spec, tools: layerTools, middleware: stack };
  });
  // native：前景子代理也跑 native，以編好的 `runnable` 交給基座，基座的 `task` 照樣 `invoke` 它。
  const inlineSubagents =
    params.loop === 'native'
      ? resolvedSubagents.map((spec) => {
          if ('runnable' in spec) return spec;
          const limit = nativeMaxTurns(spec);
          const agent = createNativeAgent({
            model: spec.model ?? model,
            name: spec.name,
            ...(spec.systemPrompt !== undefined && {
              systemPrompt: nativeSystemPrompt(spec.name, spec.systemPrompt),
            }),
            tools: spec.tools,
            middleware: spec.middleware,
            ...(params.events !== undefined && { events: params.events }),
            ...limit,
            subagent: true,
          });
          return {
            name: spec.name,
            description: spec.description,
            // 撞上限只經 `task` 的結果讓 root 知道（見 {@link withSubagentTurnLimitReply}）。
            runnable: (limit.maxTurns === undefined
              ? agent
              : withSubagentTurnLimitReply(agent)) as unknown as CompiledSubAgent['runnable'],
          };
        })
      : resolvedSubagents;

  const core = [
    // 選填的 root skills，排在檔案工具前面。
    ...(skills.length > 0
      ? [
          createSkillsMiddlewareQuietWhenEmpty(
            { backend, sources: [...skills] },
            params.contextWindowOf,
          ),
        ]
      : []),
    filesystemMiddleware(
      filesystemMiddlewareOptions({
        backend,
        permissions,
        ...(params.fileToolDescriptions !== undefined && {
          descriptions: params.fileToolDescriptions,
        }),
        fileTools: params.fileTools,
      }),
    ),
    ...(params.withoutSubagents === true
      ? []
      : [
          subAgentMiddleware({
            defaultModel: model as never,
            defaultTools: tools,
            subagents: inlineSubagents,
            parentSystemPrompt: systemPrompt,
          }),
        ]),
    createSummarizationMiddleware({ backend }),
    createPatchToolCallsMiddleware({ stateFix: params.patchToolCallsStateFix !== false }),
  ] as unknown as AgentMiddleware[];
  const memoryParts =
    memory.length > 0
      ? createMemoryMiddleware({ backend, sources: [...memory] }, undefined, params.contextWindowOf)
      : undefined;
  const tail = (memoryParts === undefined
    ? []
    : [memoryParts.hook]) as unknown as AgentMiddleware[];

  const merged = mergeMiddlewareStack(core, params.middleware as AgentMiddleware[], tail);
  const middleware =
    memoryParts === undefined ? merged : withMemoryPromptBeforeSnapshot(merged, memoryParts);
  params.onLayerTools?.(undefined, {
    tools: (tools ?? []) as LayerTools['tools'],
    baseTools: mountedBaseTools(core, middleware, backend),
  });
  const agent = createAgent({
    model: model as never,
    ...(systemPrompt !== '' && { systemPrompt }),
    tools: tools as never,
    middleware,
    checkpointer,
    store,
  });
  if (params.loop !== 'native') return adaptLangGraph(agent);
  return createNativeAgent({
    model,
    systemPrompt,
    tools: tools ?? [],
    middleware,
    ...(params.events !== undefined && { events: params.events }),
    ...(store !== undefined && { store }),
  });
}
