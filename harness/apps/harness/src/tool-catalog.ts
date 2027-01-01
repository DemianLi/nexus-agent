/**
 * 工具 schema 目錄的產生器：把**模型實際收到的**每個工具的
 * 名稱、描述、參數 schema 列成一份提交進 repo 的 `docs/reference/tool-catalog.md`。描述一改，review 時 diff 裡就看得到；
 * 目錄過期，[`tool-catalog.test.ts`](./tool-catalog.test.ts) 在 CI 裡就紅。
 *
 * **不從原始碼靜態推**——schema 靜態看不出來（拼接的描述、由
 * 設定決定的名稱）——而是真的把工具組出來、讀它們交給模型的那一份；每個套件都要在清單裡有一列，漏了就讓產生器失敗
 * （`assertManifestComplete`），清單說有工具的套件載入後零個工具也失敗。
 *
 * ## 產生的做法
 *
 * - **不是每個套件各自用預設 Config 單獨啟動。** 好幾個
 *   plugin 的設定欄位是必填（`todo` 的 `allowParallelInProgress`、`workspace-changes` 的 `root`…），出廠值寫在
 *   `harness/apps/harness/cordis.yml` 的條目上，而且有的要別的 plugin 先提供服務（`sandbox-policy`）。所以出廠
 *   清單**一次**載進產品組裝，工具各自歸給註冊它的 plugin（`registry.tools` 的 `origin`）。不在出廠清單裡的套件
 *   （選配或由外部決定工具的），清單裡明寫是哪一種，選配的用清單上給的設定單獨載。
 * - **目錄讀的是 `bindTools` 收到的那一份**（模型轉接層的 `toCompletionsTool` 轉出來的線上形狀），不是 plugin 註冊時的原物件：
 *   中間隔著圍堵與 middleware，模型看到的才是要審的東西。
 * - **基座的工具也列**：零 plugin 組裝綁到的那些，來源標成基座。
 * - **兩條產品路徑都收**：CLI（`task` 委派，沒有背景續行）與 `serve`（出廠就是背景續行：`subagent`、`list_agents`、
 *   `interrupt_agent`、`send_message`，沒有 `task`）。只收 CLI 那一條的話，web 實際看到的工具就不在目錄裡。出廠關著的
 *   選配（子代理的模型授權清單）另收一份：新增的 `list_subagent_models` 列在選配那一節，`subagent` 多出的欄位
 *   以「選配版本」接在它自己底下。兩條路都有的同名工具，描述與 schema 必須逐字相同，不同就失敗。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@nexus/cordis';
import Loader from '@nexus/cordis-plugin-loader';
import {
  createRegistry,
  filesystemToolDescriptions,
  loadPlugins,
  SEARCH_PARAMETER_DESCRIPTIONS,
  SessionRegistry,
} from '@nexus/core';
import type { PluginEntry } from '@nexus/core';
import { langChainToolOf, toLangChainTool } from '@nexus/tool-adapter';
import type { NexusTool, ToolReplay } from '@nexus/tools';
import { createToolsProvider } from './cordis-registries.js';
import { createNexusAgent } from './agent-factory.js';
import { markedReplayOf } from './tool-replay.js';
import { createCliAgent, THREAD_ID } from './assembly-root.js';
import { toCompletionsTool } from './base-chat-openai.js';
import { shippedPluginsWithOptionalRows, withSystemPromptVariables } from './fixtures.js';
import { isHostMountModule } from './host-mount.js';
import { isFunctionPluginModule } from './plugin-host.js';
import { DEFAULT_LIVE_MODEL_ID } from './live-model.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import { DEFAULT_MAX_ACTIVE_SUBAGENTS } from './settings/background-subagents.js';

/** 一個工具在目錄裡的一列。 */
export interface CatalogTool {
  readonly name: string;
  readonly description: string;
  /** 送給供應商的 `parameters`（JSON Schema）。 */
  readonly parameters: unknown;
  /** 重做標示（`tool-replay.ts`）；沒有人標過就沒有，{@link assertReplayMarked} 會擋下。 */
  readonly replay?: ToolReplay;
  /**
   * 某個設定打開之後模型看到的另一個版本（出廠關著）。同名，所以**不另開一個工具標題**（目錄標題當工具名，
   * 名單要求不重複），而是接在這個工具底下，渲染成 `####` 小節。
   */
  readonly optionalVariant?: Pick<CatalogTool, 'description' | 'parameters'>;
}

/** 一個來源底下的工具。 */
export interface CatalogSection {
  /** 來源名：plugin 的 `name`，或 {@link BASE_SOURCE}、{@link ASSEMBLY_SOURCE}。 */
  readonly source: string;
  /** 一句話交代這個來源是什麼（套件路徑、為什麼這樣列）。 */
  readonly note: string;
  readonly tools: readonly CatalogTool[];
}

/** 基座（deepagents）自己的工具：零 plugin 組裝綁到的那些。 */
export const BASE_SOURCE = '基座（deepagents）';
/** 組裝點自己加的、不經 plugin 註冊點的工具（CLI 與 serve 都有的那些）。 */
export const ASSEMBLY_SOURCE = '組裝點（harness）';
/**
 * 背景續行子代理那一組：**`serve` 出廠就是這一組**（`cordis.yml` 的 `background-subagents` 寫 `backgroundMode: continuable`），
 * CLI 不給（REPL 與一次性模式沒有可被叫醒的一輪），所以 CLI 的目錄那一份（{@link BASE_SOURCE} 裡的 `task`）與這一節是兩條產品路徑。
 */
export const BACKGROUND_SOURCE = '組裝點（harness）· 背景續行子代理（serve 出廠）';
/** 要設定打開才有的組裝點工具：今天只有授權清單存在時才註冊的 `list_subagent_models`。 */
export const OPTIONAL_SOURCE = '組裝點（harness）· 選配（出廠關著）';

/** 清單上一個套件的預期。 */
export type PackageExpectation =
  | { readonly kind: 'shipped'; readonly reason: string }
  | { readonly kind: 'disabled'; readonly reason: string }
  | {
      readonly kind: 'standalone';
      readonly reason: string;
      /** 不在出廠清單裡的選配 plugin 單獨載入用的設定。 */
      readonly config: unknown;
    }
  | { readonly kind: 'external'; readonly reason: string }
  | {
      readonly kind: 'assembly';
      readonly reason: string;
      /** 這個套件的工具不經出廠清單，由 `createCliAgent` 在某些條件下掛上，列在「組裝點」一節；這裡寫它們的名字。 */
      readonly tools: readonly string[];
    }
  | { readonly kind: 'none'; readonly reason: string };

/**
 * `harness/packages/nexus-plugin-*` 每一個套件都要在這裡有一列，說它**預期**怎麼貢獻工具：
 *
 * - `shipped`：在出廠清單裡，註冊至少一個工具；
 * - `disabled`：在出廠清單裡但停用，掛回來（`optional-rows.patch.yml`）之後註冊至少一個工具；
 * - `standalone`：不在出廠清單裡，用這一列給的設定單獨載入，要有至少一個工具；
 * - `external`：工具由設定指到的外部 server 決定，目錄列不出；
 * - `assembly`：工具由組裝點在某些條件下掛上（例如給了 `--workspace`），列在「組裝點」一節，名字寫在這一列；
 * - `none`：沒有工具（理由要寫）。
 *
 * 預期與實際對不上（清單說有工具卻零個、說沒有卻冒出工具、套件沒列、列了卻沒有這個套件）都讓產生器失敗。
 */
export const PACKAGE_MANIFEST: Readonly<Record<string, PackageExpectation>> = {
  'nexus-plugin-agent-instructions': {
    kind: 'none',
    reason: '每次 agent 呼叫開頭把工作區的 AGENTS.md 當一則使用者訊息注入（不是系統提示詞）。',
  },
  'nexus-plugin-ask-user': { kind: 'shipped', reason: '`ask_user_question`。' },
  'nexus-plugin-diagram': { kind: 'shipped', reason: '`diagram`。' },
  'nexus-plugin-echo': { kind: 'disabled', reason: '`echo`，示範工具，出廠停用。' },
  'nexus-plugin-feedback': {
    kind: 'none',
    reason: '評分與評語走 `/feedback` 命令與 wire，不是模型的工具。',
  },
  'nexus-plugin-goal': {
    kind: 'disabled',
    reason: '`get_goal`、`create_goal`、`update_goal`，出廠停用。',
  },
  'nexus-plugin-mcp': {
    kind: 'external',
    reason:
      '工具由設定指到的外部 MCP server 決定，以 `mcp__<server>__<tool>` 註冊；另有三支所有 server 共用的資源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`），只要有一列 mcp 掛上就在；沒有 mcp 列就沒有工具。',
  },
  'nexus-plugin-memory': { kind: 'none', reason: '只把記憶注入系統提示詞。' },
  'nexus-plugin-permission-presets': {
    kind: 'none',
    reason: '只提供 `/permission` 命令與 `permissions` 投影，不是模型的工具。',
  },
  'nexus-plugin-plan-mode': { kind: 'shipped', reason: '`exit_plan_mode`。' },
  'nexus-plugin-present': { kind: 'shipped', reason: '`present`。' },
  'nexus-plugin-sandbox-policy': {
    kind: 'assembly',
    reason: '`request_sandbox_escalation` 由 `createCliAgent` 在給了 `--workspace` 時掛上。',
    tools: ['request_sandbox_escalation'],
  },
  'nexus-plugin-model-live': {
    kind: 'none',
    reason: '真實供應商的模型供應端（`model.provider`、`model.catalog`），不是模型的工具。',
  },
  'nexus-plugin-model-script': {
    kind: 'none',
    reason: '腳本模型供應端（`model.provider`），不是模型的工具。',
  },
  'nexus-plugin-model-usage': {
    kind: 'none',
    reason: '逐次模型呼叫的 token 帳目開關，不是模型的工具。',
  },
  'nexus-plugin-observation-policy': {
    kind: 'none',
    reason: '「先讀後改」觀察策略的開關，不是模型的工具。',
  },
  'nexus-plugin-repeat-reminder': {
    kind: 'none',
    reason: '重複工具呼叫提醒器的設定，不是模型的工具。',
  },
  'nexus-plugin-summarization': { kind: 'none', reason: '摘要的門檻與去向設定，不是模型的工具。' },
  'nexus-plugin-tool-result-pruner': {
    kind: 'none',
    reason: '工具結果剪刀的預算設定，不是模型的工具。',
  },
  'nexus-plugin-skills': { kind: 'none', reason: '只把技能清單注入系統提示詞。' },
  'nexus-plugin-submit-record': { kind: 'disabled', reason: '`submit_record`，出廠停用。' },
  'nexus-plugin-system-prompt': { kind: 'none', reason: '只組系統提示詞。' },
  'nexus-plugin-telemetry-otel': { kind: 'none', reason: '遙測匯出，不是模型的工具。' },
  'nexus-plugin-time-context': {
    kind: 'none',
    reason:
      '每次 agent 呼叫開頭把取樣時間與距上一則訊息的時長當一則使用者訊息注入（不是系統提示詞）。',
  },
  'nexus-plugin-todo': { kind: 'shipped', reason: '`todo_write`。' },
  'nexus-plugin-token-meter': { kind: 'none', reason: '用量投影，給畫面看。' },
  'nexus-plugin-trajectory': { kind: 'none', reason: '軌跡投影，給畫面看。' },
  'nexus-plugin-workspace-changes': { kind: 'none', reason: '每一輪的改動摘要，給畫面看。' },
};

/** 一個 plugin 套件的實況。 */
export interface PackageFacts {
  /** 套件目錄名，例如 `nexus-plugin-goal`。 */
  readonly dir: string;
  /** 預設匯出的 plugin 的 `name`；套件沒有預設匯出的 plugin（例如純函式庫）就沒有。 */
  readonly pluginName: string | undefined;
}

/**
 * 完整性檢查，純函式（給突變與單測用）。
 *
 * @param packages - 磁碟上的套件。
 * @param manifest - 清單。
 * @param contributed - 載入後每個 plugin `name` 實際貢獻的工具名。
 * @param assemblyTools - 組裝點自己加的工具名（不經 plugin 註冊點的那些）。
 * @throws {Error} 任何一種預期與實際對不上，訊息指名是哪個套件、哪一種。
 */
export function assertManifestComplete(
  packages: readonly PackageFacts[],
  manifest: Readonly<Record<string, PackageExpectation>>,
  contributed: ReadonlyMap<string, readonly string[]>,
  assemblyTools: ReadonlySet<string> = new Set(),
): void {
  const problems: string[] = [];
  const onDisk = new Set(packages.map((pkg) => pkg.dir));
  for (const pkg of packages) {
    const expectation = manifest[pkg.dir];
    const tools = pkg.pluginName === undefined ? [] : (contributed.get(pkg.pluginName) ?? []);
    if (expectation === undefined) {
      problems.push(
        `${pkg.dir} 不在 PACKAGE_MANIFEST 裡：要列它是 shipped、standalone、external 還是 none（附理由）；` +
          `出廠組裝裡它註冊了：${tools.length === 0 ? '（沒有工具）' : tools.join('、')}` +
          (pkg.pluginName === undefined ? '；它沒有預設匯出的 plugin' : ''),
      );
      continue;
    }
    if (
      (expectation.kind === 'shipped' ||
        expectation.kind === 'disabled' ||
        expectation.kind === 'standalone') &&
      tools.length === 0
    ) {
      problems.push(
        `${pkg.dir} 清單說有工具（${expectation.kind}），載入後一個工具都沒有——壞掉的啟動，或清單過期`,
      );
    }
    if (expectation.kind === 'assembly') {
      for (const name of expectation.tools) {
        if (!assemblyTools.has(name)) {
          problems.push(
            `${pkg.dir} 清單說組裝點會掛 ${name}，組裝出來卻沒有它——清單過期，或那個條件沒被走到`,
          );
        }
      }
    }
    if (expectation.kind === 'none' && tools.length > 0) {
      problems.push(`${pkg.dir} 清單說沒有工具，載入後卻註冊了 ${tools.join('、')}——清單過期`);
    }
  }
  for (const dir of Object.keys(manifest)) {
    if (!onDisk.has(dir))
      problems.push(`PACKAGE_MANIFEST 列了 ${dir}，磁碟上沒有這個套件——清單過期`);
  }
  if (problems.length > 0)
    throw new Error(`工具目錄的套件清單對不上：\n- ${problems.join('\n- ')}`);
}

/** 目錄裡每一種重做標示的寫法。 */
export const REPLAY_LABELS: Readonly<Record<ToolReplay, string>> = {
  repeatable: '可以重做',
  'check-first': '先看現況',
  never: '不能重做',
};

/**
 * 出貨的工具每個都要有人標過重做標示：查的時候漏標當 `never`，不在這裡擋就沒有人會發現。
 *
 * @param tools - 目錄裡的工具。
 * @throws {Error} 有工具沒標，訊息寫出是哪幾個。
 */
export function assertReplayMarked(tools: readonly CatalogTool[]): void {
  const missing = tools.filter((tool) => tool.replay === undefined).map((tool) => tool.name);
  if (missing.length > 0) {
    throw new Error(
      `這些工具沒有重做標示：${missing.join('、')}。NexusTool 寫 \`replay\`，其餘寫進 tool-replay.ts 的 BUILTIN_REPLAY。`,
    );
  }
}

/** `harness/packages/` 底下有 `package.json` 的 `nexus-plugin-*`，依目錄名排序。 */
export function pluginPackageDirs(packagesRoot: string): readonly string[] {
  return readdirSync(packagesRoot)
    .filter(
      (dir) =>
        dir.startsWith('nexus-plugin-') && existsSync(join(packagesRoot, dir, 'package.json')),
    )
    .sort();
}

export async function packageFacts(packagesRoot: string, dir: string): Promise<PackageFacts> {
  const name = (
    JSON.parse(readFileSync(join(packagesRoot, dir, 'package.json'), 'utf8')) as { name: string }
  ).name;
  const mod = (await import(name)) as { default?: unknown; name?: unknown; apply?: unknown };
  if (isFunctionPluginModule(mod) && (typeof mod.apply === 'function' || isHostMountModule(mod))) {
    const named = typeof mod.name === 'string' && mod.name !== '' ? mod.name : undefined;
    return { dir, pluginName: named ?? String((mod.manifest as { id?: unknown }).id) };
  }
  const candidate = mod.default as { name?: unknown; apply?: unknown } | undefined;
  const isPlugin = candidate !== undefined && typeof candidate.apply === 'function';
  return { dir, pluginName: isPlugin ? String(candidate.name) : undefined };
}

type BoundTool = { name: string; description?: string };

/** 一次組裝裡模型實際綁到的工具，依名字索引。 */
function boundCatalogTools(bound: readonly unknown[]): Map<string, CatalogTool> {
  const tools = new Map<string, CatalogTool>();
  for (const candidate of bound) {
    const openai = toCompletionsTool(candidate as BoundTool, {}) as {
      function: { name: string; description?: string; parameters?: unknown };
    };
    const replay = markedReplayOf(openai.function.name, candidate as object);
    tools.set(openai.function.name, {
      name: openai.function.name,
      description: openai.function.description ?? '',
      parameters: openai.function.parameters,
      ...(replay !== undefined && { replay }),
    });
  }
  return tools;
}

/**
 * 說法跟著 backend 走的工具：給了 `--workspace` 才講 ripgrep 的語意（`grep` 是正規式、`glob` 是基名規則與修改時間序），
 * 沒給時 default 是記憶體裡的 `StateBackend`，留基座原說法（字面比對）。目錄列**給了 `--workspace` 的那一份**——那是會碰到檔案的實際用法；
 * 沒給 `--workspace` 的說法見該工具的來源（`search-descriptions.ts`、`fs-tool-descriptions.ts`）。
 */
const WORKSPACE_WORDING: Readonly<Record<string, string | undefined>> = (() => {
  const descriptions = filesystemToolDescriptions({
    readContinuation: true,
    searchDescriptions: true,
  });
  return { grep: descriptions.grep, glob: descriptions.glob };
})();

/**
 * 把 `--workspace` 那份工具裡**已知的**措辭（工具描述、{@link SEARCH_PARAMETER_DESCRIPTIONS} 那幾格參數說明）換回沒有工作區那份的，
 * 回傳值拿去跟那一份逐位元組比。換上去的字不是已知的那一句就原樣留著，比對照樣不同；`grep`、`glob` 以外的工具原樣回傳。
 */
export function withPlainWording(worded: CatalogTool, plain: CatalogTool): CatalogTool {
  const known = WORKSPACE_WORDING[worded.name];
  if (known === undefined) return worded;
  type Parameters = { properties?: Record<string, { description?: string }> };
  const parameters = worded.parameters as Parameters;
  const plainProperties = (plain.parameters as Parameters).properties ?? {};
  const properties = { ...parameters.properties };
  for (const [key, text] of Object.entries(SEARCH_PARAMETER_DESCRIPTIONS[worded.name] ?? {})) {
    const property = properties[key];
    if (property?.description !== text) continue;
    const description = plainProperties[key]?.description;
    const { description: _known, ...rest } = property;
    properties[key] = description === undefined ? rest : { ...property, description };
  }
  return {
    ...worded,
    description: worded.description === known ? plain.description : worded.description,
    parameters: { ...parameters, properties },
  };
}

/** 腳本模型答一句就收，只為了讓基座對模型 `bindTools` 一次。 */
const scripted = () => new ScriptedChatModel({ turns: [{ content: '好。' }] });

/** 零 plugin 組裝：基座與組裝點在沒有任何 plugin 時綁給模型的工具。 */
async function baseTools(): Promise<Map<string, CatalogTool>> {
  const model = scripted();
  const built = await createNexusAgent({ model, plugins: [] });
  const detach = built.attachSession(new SessionRegistry('tool-catalog-base'));
  try {
    await built.agent.invoke(toAgentInvocation('看一下。'), {
      configurable: { thread_id: 'tool-catalog-base' },
    });
    return boundCatalogTools(model.boundTools);
  } finally {
    detach();
    await built.dispose();
  }
}

/** 照一組呼叫參數跑一次產品組裝（`createCliAgent`），回模型那一輪實際綁到的工具。 */
async function assembledTools(
  invocation: Parameters<typeof createCliAgent>[0],
  shipped: readonly PluginEntry[],
  tempRoot: string,
): Promise<Map<string, CatalogTool>> {
  const assembled = await createCliAgent(invocation, shipped, tempRoot);
  assembled.attachSessions(assembled.sessions);
  try {
    await assembled.agent.invoke(toAgentInvocation('看一下。'), {
      configurable: { thread_id: THREAD_ID },
    });
    return boundCatalogTools((assembled.model as ScriptedChatModel).boundTools);
  } finally {
    await assembled.dispose();
  }
}

/**
 * 出廠清單的產品組裝：模型實際綁到的工具，加上各工具是哪個 plugin 註冊的。
 *
 * 組裝**兩種**：沒給 `--workspace`，與給了（有它才掛 `request_sandbox_escalation` 那一類）。兩邊都有的工具名，描述與
 * schema 必須逐字相同——不同就是目錄寫不出「模型看到的」那一個，直接失敗。
 */
async function shippedTools(tempRoot: string): Promise<{
  bound: Map<string, CatalogTool>;
  origins: Map<string, string>;
  background: Map<string, CatalogTool>;
  /** 授權清單打開才有的新工具。 */
  optional: Map<string, CatalogTool>;
  /** 授權清單打開之後內容跟出廠不同的同名工具，值是打開之後的那一份。 */
  optionalVariants: Map<string, CatalogTool>;
}> {
  const shipped = await shippedPluginsWithOptionalRows();
  const bound = new Map<string, CatalogTool>();
  /** 沒有工作區那一份：下面 `serve` 的兩組組裝也沒有工作區，拿它們逐位元組比。 */
  const plain = new Map<string, CatalogTool>();
  for (const workspace of [undefined, tempRoot]) {
    const assembled = await createCliAgent(
      {
        live: false,
        // 給工具結果暫存：出廠有會話日誌，`/large_tool_results/` 不是記憶體，`grep` 的說明才是出廠那一份。
        ...(workspace !== undefined && {
          workspace,
          toolResultStash: {
            rootDir: join(tempRoot, 'tool-results'),
            session: join(tempRoot, 'session'),
          },
        }),
      },
      shipped,
      tempRoot,
    );
    assembled.attachSessions(assembled.sessions);
    try {
      await assembled.agent.invoke(toAgentInvocation('看一下。'), {
        configurable: { thread_id: THREAD_ID },
      });
      for (const [name, tool] of boundCatalogTools(
        (assembled.model as ScriptedChatModel).boundTools,
      )) {
        const seen = bound.get(name);
        if (
          seen !== undefined &&
          JSON.stringify(seen) !== JSON.stringify(withPlainWording(tool, seen))
        ) {
          throw new Error(
            `工具 ${name} 在有無 --workspace 兩種組裝下描述或 schema 不同，目錄只能列一個`,
          );
        }
        if (workspace === undefined) plain.set(name, tool);
        bound.set(name, tool);
      }
    } finally {
      await assembled.dispose();
    }
  }
  // `serve` 那條：出廠就是背景續行（上限用設定的預設值），再加一份有授權清單的（`list_subagent_models` 只在那時才有）。
  // 與上面 CLI 那兩份同名的工具，描述與 schema 一樣要逐字相同，不同就是目錄寫不出「模型看到的」那一個。
  const serveBound = await assembledTools(
    { live: false, backgroundSubagents: { maxActive: DEFAULT_MAX_ACTIVE_SUBAGENTS } },
    shipped,
    tempRoot,
  );
  const optionalBound = await assembledTools(
    {
      live: false,
      backgroundSubagents: { maxActive: DEFAULT_MAX_ACTIVE_SUBAGENTS },
      modelSelectionPolicy: { allowedModels: [DEFAULT_LIVE_MODEL_ID] },
    },
    shipped,
    tempRoot,
  );
  const background = new Map<string, CatalogTool>();
  for (const [name, tool] of serveBound) {
    const seen = plain.get(name) ?? bound.get(name);
    if (seen === undefined) background.set(name, tool);
    else if (JSON.stringify(seen) !== JSON.stringify(tool)) {
      throw new Error(
        `工具 ${name} 在 CLI 與 serve（背景續行）兩種組裝下描述或 schema 不同，目錄只能列一個`,
      );
    }
  }
  // 授權清單打開時：新增的工具（`list_subagent_models`）列在選配那一節；同名但不一樣的（`subagent` 多出選模型的兩格、
  // 描述多一段）是打開之後模型看到的那個版本，掛在原工具底下（見 {@link CatalogTool.optionalVariant}）。
  const optional = new Map<string, CatalogTool>();
  const optionalVariants = new Map<string, CatalogTool>();
  for (const [name, tool] of optionalBound) {
    const seen = serveBound.get(name) ?? bound.get(name);
    if (seen === undefined) optional.set(name, tool);
    else if (JSON.stringify(seen) !== JSON.stringify(tool)) {
      optionalVariants.set(name, tool);
    }
  }
  // 歸屬另載一次：產品組裝不交出註冊表。載入同一份清單、同一組補的服務，`origin` 就是註冊那一列的 plugin。
  const { registry, dispose } = await loadPlugins(
    withSystemPromptVariables(shipped),
    createRegistry({ adaptTool: toLangChainTool }),
  );
  try {
    const origins = new Map<string, string>();
    for (const name of registry.tools.effective().keys()) {
      const origin = registry.tools.resolve(name)?.origin.name;
      if (origin !== undefined) origins.set(name, origin);
    }
    return { bound, origins, background, optional, optionalVariants };
  } finally {
    await dispose();
  }
}

/**
 * 不在出廠清單的選配 plugin，用清單上的設定單獨載入，回它註冊的工具。
 *
 * 樹上的函式插件掛在一棵只有工具登記處的樹上，工具經宿主的轉接器轉成模型拿到的那個形狀；`NexusPlugin` 走 `loadPlugins`。
 */
async function standaloneTools(
  packagesRoot: string,
  dir: string,
  config: unknown,
): Promise<Map<string, CatalogTool>> {
  const name = (
    JSON.parse(readFileSync(join(packagesRoot, dir, 'package.json'), 'utf8')) as { name: string }
  ).name;
  const mod = (await import(name)) as Record<string, unknown>;
  if (isFunctionPluginModule(mod)) {
    return isV2Module(mod) ? v2Tools(mod, config) : treeTools(mod, config);
  }
  const plugin = (mod as { default: PluginEntry['plugin'] }).default;
  const { registry, dispose } = await loadPlugins(
    withSystemPromptVariables([{ plugin, config } as PluginEntry]),
    createRegistry({ adaptTool: toLangChainTool }),
  );
  try {
    return boundCatalogTools([...registry.tools.effective().values()].map((entry) => entry.value));
  } finally {
    await dispose();
  }
}

interface V2Module {
  readonly manifest: { readonly contract?: unknown; readonly config?: unknown };
  readonly apply: (
    handles: {
      readonly tools: { register(tool: NexusTool): void };
      readonly log: { info(message: string): void };
    },
    config: unknown,
    signal: AbortSignal,
  ) => void | Promise<void>;
}

export function isV2Module(mod: object): mod is V2Module {
  const manifest = (mod as { manifest?: { contract?: unknown } }).manifest;
  return manifest?.contract === 'v2' && typeof (mod as { apply?: unknown }).apply === 'function';
}

/**
 * 新契約的插件不經 Cordis：照 manifest 的設定 schema 驗設定，
 * 拿一份只記 `tools.register` 的 handle 跑一次 `apply`，交回登記的工具。
 */
export async function v2Tools(module: object, config: unknown): Promise<Map<string, CatalogTool>> {
  const mod = module as V2Module;
  const schema = mod.manifest.config as { parse(value: unknown): unknown } | undefined;
  const registered: NexusTool[] = [];
  const controller = new AbortController();
  try {
    await mod.apply(
      {
        tools: { register: (tool) => void registered.push(tool) },
        log: { info: () => undefined },
      },
      schema === undefined ? config : schema.parse(config ?? {}),
      controller.signal,
    );
    return boundCatalogTools(registered.map((tool) => toLangChainTool(tool)));
  } finally {
    controller.abort();
  }
}

/** 函式插件掛上只有 `tools` 一列的樹，交回它登記的工具。 */
async function treeTools(mod: object, config: unknown): Promise<Map<string, CatalogTool>> {
  const provider = createToolsProvider();
  const root = new Context();
  try {
    await root.plugin(Loader);
    Object.assign(root.loader.builtins, { tools: provider.Provider, standalone: mod });
    await root.loader.create({ id: 'tools', name: 'cordis:tools' } as never, null);
    await root.loader.create(
      { id: 'standalone', name: 'cordis:standalone', config } as never,
      null,
    );
    await root.loader.await();
    return boundCatalogTools(provider.entries().map((entry) => langChainToolOf(entry.tool)));
  } finally {
    await root.fiber.dispose();
  }
}

/**
 * 產生目錄的資料。
 *
 * @param repoRoot - repo 根（找 `harness/packages/`）。
 * @returns 依來源排序的區段，區段內依工具名排序。
 * @throws {Error} 完整性檢查沒過，見 {@link assertManifestComplete}。
 */
export async function collectToolCatalog(repoRoot: string): Promise<readonly CatalogSection[]> {
  const packagesRoot = join(repoRoot, 'harness', 'packages');
  const dirs = pluginPackageDirs(packagesRoot);
  const facts = await Promise.all(dirs.map((dir) => packageFacts(packagesRoot, dir)));

  const base = await baseTools();
  const tempRoot = mkdtempSync(join(tmpdir(), 'nexus-tool-catalog-'));
  let shipped: Awaited<ReturnType<typeof shippedTools>>;
  try {
    shipped = await shippedTools(tempRoot);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  const { bound, origins, background, optional, optionalVariants } = shipped;

  const byPlugin = new Map<string, CatalogTool[]>();
  const contributed = new Map<string, string[]>();
  const record = (pluginName: string, tool: CatalogTool): void => {
    byPlugin.set(pluginName, [...(byPlugin.get(pluginName) ?? []), tool]);
    contributed.set(pluginName, [...(contributed.get(pluginName) ?? []), tool.name]);
  };

  const assembly: CatalogTool[] = [];
  for (const [name, tool] of bound) {
    if (base.has(name)) continue;
    const origin = origins.get(name);
    if (origin === undefined) assembly.push(tool);
    else record(origin, tool);
  }

  for (const pkg of facts) {
    const expectation = PACKAGE_MANIFEST[pkg.dir];
    if (expectation?.kind !== 'standalone' || pkg.pluginName === undefined) continue;
    for (const tool of (
      await standaloneTools(packagesRoot, pkg.dir, expectation.config)
    ).values()) {
      record(pkg.pluginName, tool);
    }
  }

  assertManifestComplete(
    facts,
    PACKAGE_MANIFEST,
    contributed,
    new Set(assembly.map((tool) => tool.name)),
  );
  assertReplayMarked([
    ...base.values(),
    ...assembly,
    ...background.values(),
    ...optional.values(),
    ...[...byPlugin.values()].flat(),
  ]);

  const byName = (left: CatalogTool, right: CatalogTool): number =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  const sections: CatalogSection[] = [
    {
      source: BASE_SOURCE,
      note: '零 plugin 組裝時基座與組裝點綁給模型的工具。`grep`、`glob` 列的是給了 `--workspace` 的說法（講 ripgrep 的語意）；沒給時是基座原文。',
      // 模型實際收到的是出廠組裝那一份（例如 `task` 的描述帶著出廠清單上的子代理）；零 plugin 組裝只決定「哪些算基座」。
      tools: [...base.values()].map((tool) => bound.get(tool.name) ?? tool).sort(byName),
    },
  ];
  if (assembly.length > 0) {
    sections.push({
      source: ASSEMBLY_SOURCE,
      note: '出廠組裝多綁的、不經 plugin 註冊點的工具。',
      tools: assembly.sort(byName),
    });
  }
  if (background.size > 0) {
    sections.push({
      source: BACKGROUND_SOURCE,
      note:
        '`serve` 出廠就是背景續行（`cordis.yml` 的 `background-subagents` 是 `continuable`）：模型看到的委派工具是 `subagent`，' +
        '沒有基座的 `task`；CLI 不給這一組，委派用 `task`（列在基座那一節）。',
      tools: [...background.values()].sort(byName),
    });
  }
  if (optional.size > 0) {
    sections.push({
      source: OPTIONAL_SOURCE,
      note: '出廠關著，設定打開才有（`subagent-model-selection` 的授權清單）：新增這一個工具；同時 `subagent` 會多出選模型的兩格，那個版本接在 `subagent` 底下。',
      tools: [...optional.values()].sort(byName),
    });
  }
  for (const pluginName of [...byPlugin.keys()].sort()) {
    const dir = facts.find((pkg) => pkg.pluginName === pluginName)?.dir;
    sections.push({
      source: pluginName,
      note:
        dir === undefined
          ? 'plugin'
          : `plugin，套件 harness/packages/${dir}` +
            (PACKAGE_MANIFEST[dir]?.kind === 'disabled'
              ? '。**出廠停用**，patch 寫 `disabled: false` 才有。'
              : ''),
      tools: [...(byPlugin.get(pluginName) ?? [])].sort(byName),
    });
  }
  return sections.map((section) => ({
    ...section,
    tools: section.tools.map((tool) => {
      const variant = optionalVariants.get(tool.name);
      return variant === undefined
        ? tool
        : {
            ...tool,
            optionalVariant: { description: variant.description, parameters: variant.parameters },
          };
    }),
  }));
}

/** 目錄檔頭，也是「怎麼重新產生」的唯一出處。 */
export const CATALOG_REGEN_COMMAND = 'pnpm --filter @nexus/harness run gen-tool-catalog';

/**
 * 把區段排成 markdown。輸出只由工具資料決定：排序固定、沒有時間或路徑。
 *
 * @param sections - {@link collectToolCatalog} 的結果。
 * @returns 整份目錄的文字，結尾一個換行。
 */
export function renderToolCatalog(sections: readonly CatalogSection[]): string {
  // 每個工具標題算一個：選配那一節裡同名的另一個版本也各算一個。
  const total = sections.reduce((sum, section) => sum + section.tools.length, 0);
  const lines: string[] = [
    '# 工具 schema 目錄',
    '',
    `模型實際收到的每個工具的名稱、描述與參數 schema（共 ${String(total)} 個）。**這份檔案由程式產生，不要手改**：`,
    '',
    '```bash',
    CATALOG_REGEN_COMMAND,
    '```',
    '',
    '`harness/apps/harness/src/tool-catalog.test.ts` 在 CI 裡驗它沒有過期；改了工具的名稱、描述或參數，重新產生並一起提交，',
    'review 時就看得到模型看到的字變了什麼。範圍與做法見 `harness/apps/harness/src/tool-catalog.ts` 的檔頭。',
    '',
  ];
  for (const section of sections) {
    lines.push(`## ${section.source}`, '', section.note, '');
    for (const tool of section.tools) {
      lines.push(
        `### \`${tool.name}\``,
        '',
        ...(tool.replay === undefined ? [] : [`重做標示：${REPLAY_LABELS[tool.replay]}`, '']),
        '描述：',
        '',
        '```text',
        tool.description,
        '```',
        '',
        '參數：',
        '',
        '```json',
        JSON.stringify(tool.parameters, null, 2),
        '```',
        '',
      );
      if (tool.optionalVariant !== undefined) {
        lines.push(
          '#### 選配打開之後的版本（出廠關著）',
          '',
          '描述：',
          '',
          '```text',
          tool.optionalVariant.description,
          '```',
          '',
          '參數：',
          '',
          '```json',
          JSON.stringify(tool.optionalVariant.parameters, null, 2),
          '```',
          '',
        );
      }
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
