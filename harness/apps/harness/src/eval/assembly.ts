/**
 * 基準任務的組裝 —— **跟 serve 一條 thread 組出來的是同一份**，CI 那半與真模型比較那半共用。
 *
 * 量尺量的要是出貨的那一份，不然每張改提示詞的卡附的前後對照量的是別的東西。
 * 所以這裡不自己列清單、不自己寫提示詞：
 *
 * - 清單是 {@link shippedServePlugins}（出貨層加 serve 專屬層），跟 `serve` 零設定時組出來的相同；
 * - 組 agent 走相容層的 `assembly.create`（`cordis-root.ts` 的 `compatLayer`，它呼叫 `createCliAgent`），serve 每條 thread
 *   也是這一條（`serve-run.ts` 的 `assembly.create`）；入口那一列的答題管道、有圍堵都照 serve 交；
 * - 私有可寫根與唯讀共用區是這一次的暫存目錄，核准政策不傳（serve 不傳，維持出廠值）；
 *   `stepInbox`、背景續行（`background-subagents` 那一列是 `continuable` 時）與子代理選模型的政策，照 `serve-run.ts` 同一個條件傳。
 *   背景續行與子代理選模型會改系統提示詞與工具（背景續行把 `task` 換成 `subagent`，多一句派工指引），漏傳就不是 serve 送出的那一份；
 *   `stepInbox` 不改請求內容，照傳是為了行為與 serve 一致。
 *   serve 另外傳的 `liveModel`、`credentials`、附件、工具結果暫存、標題與 `optionalEntries`，這裡沒傳：它們不碰請求內容，或假模型沒有。
 *
 * **這是唯一的定義點**，`runner.ts` 從這裡拿。
 *
 * ## 跟真的 serve 不同的地方
 *
 * - 模型是注進來的實例（CI 傳假模型、供應商比較傳真模型），用一列只回這顆實例的提供者掛在選擇列上（跟 `withScriptedModel` 同形），
 *   不走 `--live`。系統提示詞的 `{{model}}` 跟著注進來的實例走：沒貼路由標籤的（CI 的假模型）是 `SCRIPTED_MODEL_NAME`，
 *   貼了標籤的（`createLiveModel` 的真模型）是它的 id。結果檔那邊因此每個模型各記一份（`shippedSystemPrompt(plugins, modelId)`）。
 * - 會話日誌只存在行程內、不落盤（見 `runner.ts` 檔頭）：組裝完接上 `built.sessions` 那一份註冊表，對話史跟 serve 一樣從日誌推
 *   （`historySource` 取預設的 `log`）。呼叫端的 `thread_id` 一律是 `THREAD_ID`（`assembly-root.ts`），那一份註冊表認的就是它。
 *   `assembly.test.ts` 對著真的 `runServe` 比過系統提示詞逐位元組相同。
 *
 * @module
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentModel, PluginEntry } from '@nexus/core';
import { z } from 'zod';

import { THREAD_ID } from '../assembly-root.js';
import { createCordisRoot, entryApprovalChannel } from '../cordis-root.js';
import type { NexusAssembly } from '../cordis-root.js';
import { shippedServePlugins } from '../fixtures.js';
import { modelSelectionPolicyFor } from '../model-selection-policy.js';
import type { ModelProviderPlugin } from '../model-provider.js';
import { backgroundSubagentsPlugin } from '../settings/background-subagents.js';
import { startupSetting } from '../settings/startup.js';
import { subagentModelSelectionPlugin } from '../settings/subagent-model-selection.js';

export { THREAD_ID };

type CliAgent = Awaited<ReturnType<NexusAssembly['create']>>;

/** 掛在選擇列上、回注進來那顆實例的提供者的 id。 */
const EVAL_MODEL_PROVIDER = 'eval-model';

/**
 * 把選擇列（`agent-default-model`）指到一列只回 `model` 的提供者，其餘一列不動、順序不變。
 *
 * @param plugins - 出貨清單。
 * @param model - 這一輪的受測模型。
 * @throws {Error} 清單上找不到選擇列——出貨清單改了名，這裡要跟著改，不要靜靜退回出貨的腳本。
 */
export function withModel(
  plugins: readonly PluginEntry[],
  model: AgentModel,
): readonly PluginEntry[] {
  let selected = false;
  const rows = plugins.map((entry) => {
    if (entry.id !== 'agent-default-model') return entry;
    selected = true;
    return { ...entry, config: { provider: EVAL_MODEL_PROVIDER } };
  });
  if (!selected) throw new Error('清單上沒有 agent-default-model 那一列，換不了模型');
  const provider: ModelProviderPlugin<Record<string, never>> = {
    name: 'eval-model',
    Config: z.strictObject({}),
    apply: () => {},
    createModel: () => model as BaseChatModel,
  };
  return [...rows, { id: EVAL_MODEL_PROVIDER, plugin: provider, config: {} }];
}

/** 組好的基準任務 agent。 */
export interface BenchmarkAgent {
  readonly agent: CliAgent['agent'];
  /** agent 手上的那顆模型（`bindTools` 之前的那一份），讀工具綁定用。 */
  readonly model: CliAgent['model'];
  /**
   * 現在虛擬檔案系統裡所有檔案的文字，鍵是工具看到的絕對路徑（`/` 就是私有可寫根）。要在 {@link dispose} 之前呼叫。
   * 不是 UTF-8 文字的檔照 UTF-8 解碼（有損）。
   */
  files(): Promise<Readonly<Record<string, string>>>;
  /**
   * 每一輪 `invoke` 之前先呼叫：把這一輪人說的話記進行程內的會話日誌（`turn/start`），跟 CLI 的 `runTurn` 與 serve 的 pump 一樣。
   * 對話史從日誌推，沒記的話，下一輪就看不到這一輪的人話。
   */
  beginTurn(text: string): void;
  /** 收掉 agent、樹與暫存目錄。 */
  dispose(): Promise<void>;
}

export interface OpenBenchmarkAgentOptions {
  /** 這一輪的受測模型。 */
  readonly model: AgentModel;
  /** 迴圈上限；省略即組裝點的預設。 */
  readonly recursionLimit?: number;
  /** 整份清單換成這一份（測試用：在出貨清單上動一句提示詞）；省略即出貨清單。 */
  readonly plugins?: readonly PluginEntry[];
  /** 開跑前先放進虛擬檔案系統的檔案，鍵是工具看到的絕對路徑（如 `/notes.md`）。 */
  readonly seedFiles?: Readonly<Record<string, string>>;
  /** 開跑前放進唯讀共用區的檔案，鍵是共用區裡的路徑（工具看到的是 `/shared` 加上它）。 */
  readonly sharedFiles?: Readonly<Record<string, string>>;
}

async function readTree(root: string, at = root): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(at, { withFileTypes: true })) {
    const path = join(at, entry.name);
    if (entry.isDirectory()) Object.assign(found, await readTree(root, path));
    else if (entry.isFile()) {
      found[`/${relative(root, path).split(sep).join(posix.sep)}`] = await readFile(path, 'utf8');
    }
  }
  return found;
}

async function seed(
  root: string,
  option: 'seedFiles' | 'sharedFiles',
  files: Readonly<Record<string, string>> = {},
): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    if (!path.startsWith('/')) throw new Error(`${option} 的路徑要是絕對路徑：${path}`);
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
}

/**
 * 組一個跟 serve 一條 thread 同形的 agent。
 *
 * 每次呼叫建一棵新的根、新的暫存目錄：虛擬 FS 與對話狀態都不跨題。
 *
 * @throws {Error} 出貨清單有列沒掛上，或組裝失敗；已經開的東西先收掉再拋。
 */
export async function openBenchmarkAgent(
  options: OpenBenchmarkAgentOptions,
): Promise<BenchmarkAgent> {
  const base = options.plugins ?? (await shippedServePlugins());
  const plugins = withModel(base, options.model);
  const scratch = await mkdtemp(join(tmpdir(), 'nexus-eval-'));
  const privateRoot = join(scratch, 'private');
  const sharedRoot = join(scratch, 'shared');
  const root = createCordisRoot({ channel: entryApprovalChannel(undefined), contained: true });
  let built: CliAgent | undefined;
  try {
    await mkdir(privateRoot);
    await mkdir(sharedRoot);
    await seed(privateRoot, 'seedFiles', options.seedFiles);
    await seed(sharedRoot, 'sharedFiles', options.sharedFiles);
    const assembly = await root.boot('serve', { plugins, cwd: scratch });
    const background = startupSetting(plugins, backgroundSubagentsPlugin);
    const modelSelectionPolicy = modelSelectionPolicyFor({
      resumedEvents: undefined,
      setting: startupSetting(plugins, subagentModelSelectionPlugin),
    });
    built = await assembly.create(
      {
        live: false,
        workspace: sharedRoot,
        workspaceRoot: privateRoot,
        sharedWorkspaceRoot: sharedRoot,
        stepInbox: true,
        ...(modelSelectionPolicy !== undefined && { modelSelectionPolicy }),
        ...(background.backgroundMode === 'continuable' && {
          backgroundSubagents: { maxActive: background.maxActiveSubagents },
        }),
        ...(options.recursionLimit === undefined ? {} : { recursionLimit: options.recursionLimit }),
      },
      { plugins },
    );
  } catch (error) {
    await built?.dispose().catch(() => {});
    await root.dispose().catch(() => {});
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
  const opened = built;
  opened.attachSessions(opened.sessions);
  return {
    agent: opened.agent,
    model: opened.model,
    files: () => readTree(privateRoot),
    beginTurn: (text) => {
      opened.sessionLog.append('turn/start', { kind: 'message', text });
    },
    dispose: async () => {
      try {
        await opened.dispose();
      } finally {
        await root.dispose();
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}
