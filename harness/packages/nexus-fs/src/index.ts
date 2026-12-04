/**
 * `@nexus/fs`：**工具在呼叫當下拿到「這條 thread 的 fs」** 這個接縫的定義套件（決議 §3-4 第 16 條，定義、提供者、消費者三角色分開；
 * [#1466](https://github.com/DemianLi/nexus-agent/issues/1466) Q2 (a)、Q2-1 (a)，Part of #1385；逐條 thread 接縫的第四段，
 * #1418 → #1458 → #1463 → 這張）。
 *
 * 要讀寫工作區檔案的工具（`submit_record`；之後是 `present`）要拿的是**工具實際讀寫的那一個 backend**。但那個 backend 是
 * **逐條 thread 的物件**：會話歷史與工具結果暫存的路由帶 thread 的鑰匙，`--workspace` 下的 fence
 * （`SandboxModeController`，`/permission` 切的就是它）綁在每條 thread 各一顆的 controller 上。所以行程級的單例做不到，
 * 工具要在**呼叫當下**依這次呼叫屬於哪一條 thread，找回那條 thread 自己的把手。
 *
 * | 角色 | 是誰 | 依賴什麼 |
 * | --- | --- | --- |
 * | 定義 | 這個套件主入口：`fsToken`、{@link FsLookupService}、{@link FsLookup}，與 `FsService`、`virtualPathOf` 的單向轉出 | `@nexus/sdk`，與 `@nexus/core`（只轉出，不寫實作） |
 * | 提供者 | 樹上一列內建列，行程級（`@nexus/fs/provider`），**由宿主把「這次呼叫找哪一條 thread 的把手」的挑法交給它** | 這個套件、`@nexus/sdk` |
 * | 消費者 | 要讀寫工作區的模型工具，今天是 `submit-record` | **只有這個套件**與 `@nexus/sdk`，永不 import 提供者 |
 *
 * ## 為什麼是逐 thread 的把手，不是全域單例
 *
 * 我們每條 thread 的 backend 是 deepagents 的 `CompositeBackend`，路由（會話歷史、工具結果暫存、附件、
 * plugin 的 `backend.mount()`）與 fence 都**綁在每次組裝新建的物件上**，沒有「同一個 fs、換參數」的介面；拆成「全域 fs＋每次
 * 呼叫的政策參數」等於重寫整層 backend，遷移卡做不到（#1466 Q2 (c)）。
 *
 * 所以退到「**呼叫當下依 thread 找回那條 thread 自己的把手**」，與 {@link https://github.com/DemianLi/nexus-agent/issues/1463 | 會話查找}
 * 同一個形狀——同一張登記表（一次 `attachSession` 登記一筆，這一筆同時帶這條 thread 的會話註冊表與 fs 把手）、同一支挑法
 * （`@nexus/core` 的 `pickBoundForCall`）。**不另建 backend**：把手就是這次組裝 host-services 裡那一格 `fs` 服務。
 *
 * ## 偏離登記：型別只做單向轉出，實作留在 `@nexus/core`（同 `@nexus/session`）
 *
 * `FsService` 與它的 `createFsService`／`settleFsService`（fold 填值）住在 core 的 `fs-service.ts`；抽出實作是橫跨核心的一刀
 * （#1421 Q2 (b)），這張不做。所以這裡**只轉出型別**，`@nexus/core` 放 `peerDependencies`（不能讓安裝結果出現第二份 core）。
 * **撤除條件**：與 `@nexus/session`、`@nexus/projections` 同（Q2 (b)）。
 *
 * ## 只剩一筆登記時也核對 `thread_id`（#1482）
 *
 * 行程級的查找在**只剩一筆**登記時，呼叫帶了 `thread_id` 而那一筆不擁有它，回 `ambiguous`，不把唯一剩下的另一條 thread 當成它的主人
 * ——**對 fs 這是安全邊界**：fence 是每條 thread 各一顆，一條 thread 收尾途中還在飛的工具若被挑到別人身上，會寫進別人的 backend、
 * 套用別人的 fence。沒帶 `thread_id` 的呼叫與相容層的 `registry.sessions.forCall` 維持「只有一筆就是它」。挑法仍只寫在 core 的
 * `pickBoundForCall`；細節與收尾順序見 `docs/plugin-contract.md`。
 *
 * @module
 */

import type {
  FsService,
  SandboxGrantLedger,
  SandboxMode,
  SessionAddress,
  SessionLog,
} from '@nexus/core';
import { defineToken } from '@nexus/sdk';

// 型別出口（#1466 Q2-1 (a)）：工具要在簽名裡寫 `FsService`，但不能 import `@nexus/core`。單向轉出，實作留在 core。
export type { FsService, SessionAddress } from '@nexus/core';

// 路徑換算（#1469 Q4 (a)）：把模型給的路徑換成 backend 命名空間裡的虛擬路徑（相對路徑以工作區根為起點、`..` 夾回根）。
// 它是 backend 命名空間的規則，跟 fs 走，所以放這裡而不放 `@nexus/tool-result`。單向轉出，實作留在 core（讀檔路由與
// workspace-changes 共用那一份，不在這裡另寫）。
export { virtualPathOf } from '@nexus/core';

// 路由前綴的判斷（#2082）：「在不在 `offWorkspacePrefixes()` 某一個底下」跟上面同一個理由跟 fs 走，實作同樣留在 core。
export { isUnderAnyPrefix } from '@nexus/core';

// 共用區的服務名（#2557）：值是這條 thread 的唯讀共用區前綴，fold 讀它填 `FsService.sharedWorkspacePrefix()`，所以跟 fs 走。
// `sandbox-policy` 據它在政策句多講一句，升級工具也據它不為共用區底下的目標問人。定義留在 core。
export { SHARED_WORKSPACE_SERVICE } from '@nexus/core';

// 工作區根與改動紀錄（#3554）：服務名跟工作區走；`hostPathOf` 是模型路徑到主機路徑的那一步，同 `virtualPathOf`。單向轉出。
export { hostPathOf, WORKSPACE_CHANGES_SERVICE, WORKSPACE_ROOT_SERVICE } from '@nexus/core';

/**
 * 契約版本（semver）。介面破壞性改動跳 major，消費者的範圍擋下不相容的提供者。
 *
 * `1.1.0`（#1469）：`FsService` 多 `hasWorkspace()`，`offWorkspacePrefixes()` 把 plugin 用 `backend.mount()` 掛的前綴也併進來
 * （兩樣都在 fold 填 backend 的同一處算）；另轉出 `virtualPathOf`。向後相容的新增：只用 `backend()` 的消費者
 * （`submit-record`，宣告 `^1.0.0`）照常。
 *
 * `1.2.0`（[#1491](https://github.com/DemianLi/nexus-agent/issues/1491) Q4 (a)）：`FsLookupService` 多 `workspaceRoot()`——**行程級**的工作區事實
 * （主機上的可寫根；沒給 `--workspace` 是 `undefined`），由入口建樹時交進來，`permission-presets` 在 `apply` 當下據它決定掛不掛 `/permission`、
 * 並在 `/permission` 不帶引數時報可寫根。
 *
 * `2.0.0`（[#1774](https://github.com/DemianLi/nexus-agent/issues/1774)，重開 #1491 Q4 (a) 的「主機上的可寫根」那一半，demian 2026-10-20 拍板）：
 * **可寫根從行程級的一格改成逐條 thread 的一格**。破壞性改動，所以跳 major：
 *
 * - `FsLookupService.workspaceRoot()` **拿掉**，換成 `hasContainment()`——行程級只留「有沒有圍堵」這一格（`apply` 當下就要知道，不依 thread 挑）。
 * - `FsService.workspaceRoot()`（`@nexus/core`）：**這條 thread** 的可寫根，跟 `hasWorkspace()` 並列，fold 當下一起算。
 * - `FsLookupService.forThread(threadId)`：依 root 會話 id（＝thread id）**精確**找回那條 thread 的把手，給手上沒有工具呼叫設定、只有
 *   `sessionLog` 的命令 handler 用（`/permission` 不帶引數時報這條 thread 的根）。**不套「只剩一筆就是它」的退路**：fs 是安全邊界（#1482），
 *   查不到就是 `undefined`，不猜。
 *
 * 這一版不改任何行為：每條 thread 拿到的仍是 `--workspace` 解析出來的那一個根；每條 thread 配自己的根是之後的事。消費者的範圍一起跳到 `^2.0.0`。
 *
 * `2.1.0`（[#1775](https://github.com/DemianLi/nexus-agent/issues/1775)）：`FsService` 多 `sharedWorkspacePrefix()`——新 thread 有私有可寫根、
 * `--workspace` 退成唯讀共用區時，共用區在模型位址空間裡的前綴（沒有共用區是 `undefined`）。向後相容的新增：只用 `backend()`／`workspaceRoot()` 等
 * 既有方法的消費者（`^2.0.0`）照常；要讀共用區的消費者（`agent-instructions`、`skill-invocation`）宣告 `^2.1.0`。
 *
 * `2.2.0`（[#1919](https://github.com/DemianLi/nexus-agent/issues/1919)）：`FsService` 多 `skillSources()`——這條 thread 要掃的技能來源，就是
 * 折進這次組裝、模型清單用的那一份（有共用區的 thread 已換到共用區底下）。向後相容的新增；`skill-invocation` 讀它，宣告 `^2.2.0`。
 */
export const FS_LOOKUP_CONTRACT_VERSION = '2.2.0';

/**
 * 找這次呼叫那條 thread 的 fs 把手的結果。
 *
 * 形狀對應 {@link https://github.com/DemianLi/nexus-agent/issues/1463 | 會話查找}（`SessionLookup`）的四種：成功帶的是
 * **把手**而不是日誌。工具對三種失敗**一律同一句話**（`submit-record` 的 `SUBMIT_RECORD_NO_BACKEND_MESSAGE`，#1466 Q3）；
 * 分開成不同的 `kind` 是給宿主與測試看的，不是給模型看的。
 */
export type FsLookup =
  /** 找到了：這條 thread 的把手，與這次呼叫在那條 thread 裡的位址。 */
  | { readonly kind: 'ok'; readonly fs: FsService; readonly address: SessionAddress }
  /** 行程裡沒有任何一條 thread 登記過（沒綁、組裝點沒接 `attachSessions`、或已經撤了）。 */
  | { readonly kind: 'not-attached' }
  /** 找到了 thread，但呼叫設定算不出位址（沒有 `configurable`、`checkpoint_ns` 不認得）。 */
  | { readonly kind: 'unknown-caller' }
  /** 不只一條 thread 活著，而呼叫沒帶（或帶了誰都不認得的）`thread_id`。`count` 是活著的 thread 數。 */
  | { readonly kind: 'ambiguous'; readonly count: number };

/** fs 查找：這次工具呼叫該讀寫哪一條 thread 的 backend。 */
export interface FsLookupService {
  /**
   * **模型工具問「我這次呼叫該用哪一個 fs」的地方**（為什麼逐 thread 見檔頭）。
   *
   * 挑法與四種結果的意思見 {@link FsLookup}。服務看的是**行程裡每一條活著的 thread**，所以多條 thread 同時活著時，
   * **每一次呼叫都靠 `thread_id` 認出主人**——工具要把整個呼叫設定（handler 的第二個參數）原樣傳進來。
   *
   * 回來的把手的 {@link FsService.backend} **也要在呼叫當下才讀**（fold 之前是 `undefined`）。消費者在 `apply` 當下把這個服務
   * 抓進閉包（列卸載之後經 `ctx` 取服務會拋，抓住的那份仍可呼叫）。
   *
   * @param invocation - 工具 handler 的第二個參數（`ToolRunnableConfig`）。
   */
  forCall(invocation: unknown): FsLookup;

  /**
   * **依 thread 精確找回那條 thread 的 fs 把手**（#1774）。給手上沒有工具呼叫設定的呼叫端用——今天是命令 handler，它只有 `sessionLog`
   * （其 `sessionId` 就是 root 會話 id＝thread id）。
   *
   * 跟 {@link forCall} 的差別：**不挑、不退路**。`threadId` 沒有登記（沒綁、已撤、或是別的行程的 id）就是 `undefined`，即使行程裡只剩一條活著的
   * thread 也不把它當成答案——fs 是安全邊界（#1482），猜錯是讀到別條 thread 的根。
   *
   * @param threadId - root 會話 id（＝thread id）。
   * @returns 那條 thread 的把手；沒有登記是 `undefined`。把手的 {@link FsService.workspaceRoot} 與 {@link FsService.backend} 都要在呼叫當下才讀。
   */
  forThread(threadId: string): FsService | undefined;

  /**
   * **這個行程有沒有圍堵**（給了 `--workspace`）。行程級、整台一份，由入口建樹時交進來（前例 #1458 的 `channel`）。
   *
   * 它回答的是 `apply` 當下就要知道的事（「要不要掛 `/permission`」），所以不依 thread 挑、不需要呼叫設定。**不回根**：根是逐條 thread 的，
   * 從 {@link FsService.workspaceRoot} 讀（{@link forCall}、{@link forThread} 取得把手）。要問**這一條 thread** 有沒有工作區用 {@link FsService.hasWorkspace}。
   */
  hasContainment(): boolean;
}

/** `fs` 服務的 token。 */
export const fsToken = defineToken<FsLookupService>('fs', FS_LOOKUP_CONTRACT_VERSION);

/**
 * 圍堵政策這個服務的名字（宿主交給 `@nexus/plugin-sandbox-policy`）。**有圍堵時是硬相依**：{@link FS_CONTAINMENT_SERVICE}
 * 在而它不在，那顆插件組 thread 時當場拋。沒有圍堵時不需要它。
 */
export const SANDBOX_POLICY_SERVICE = 'sandboxPolicy';

/**
 * 圍堵政策的協作者：{@link SANDBOX_POLICY_SERVICE} 的值，逐次組裝一份。
 *
 * **控制器的建構參數由組裝點交，不走列的設定**：列設定是行程級的，而 serve 的起始模式逐 thread 不同（續接值來自那條 thread 的日誌）。
 */
export interface SandboxPolicyService {
  /** 這次組裝的鍵：組裝點拿它向 {@link SandboxModeService.forThread} 取這條 thread 的那一格。 */
  readonly thread: object;
  /** 起始那一格：續接的日誌記的值，新會話是 `--sandbox`。省略由控制器取它的預設。 */
  readonly initialMode?: SandboxMode;
  /** 可寫根在主機上的絕對路徑。只用在 `/permission` 報給人看；講給模型聽的那句不用它。 */
  readonly rootDir: string;
  /**
   * 這個目標是不是不論模式、不認領 grant 都寫不進去；是的話回理由。升級工具據它不掛核准卡（#2078）。
   * 判斷跟 fence 擋變更的是同一份規則，所以由組裝點從 fence 拿來交。省略＝沒有這種目標。
   */
  readonly reservedReason?: (target: string) => Promise<string | undefined>;
}

/**
 * 背景子代理被叫醒、讀回委派快照時的上限（[#1739](https://github.com/DemianLi/nexus-agent/issues/1739)）：收到的是日誌上記的那一格與子代理的日誌，
 * 回傳這一輪實際用的那一格（不收就原樣回傳）。**純函式、不寫日誌**；由宿主在權限組合服務 `start` 之後設上。
 */
export type DelegationCeiling = (
  recorded: SandboxMode,
  log: Pick<SessionLog, 'sessionId'>,
) => SandboxMode;

/**
 * 一條 thread 的沙箱模式：現在那一格、授權帳本、切換與委派快照。狀態住在提供它的插件裡，各成員的語意見
 * `@nexus/plugin-sandbox-policy` 的 `sandbox-mode.ts`。
 */
export interface SandboxModeHandle extends SandboxGrantLedger {
  /** 這一刻是哪一格；在子代理裡是委派那一刻拍下的那一格。 */
  readonly current: SandboxMode;
  switchTo(next: SandboxMode): void;
  /** 進去之前同步拍下這一格，`run` 裡讀到的都是它。 */
  delegate<T>(run: () => T): T;
  /** 用子代理日誌上記的那一格跑 `run`；日誌上沒有就拋。 */
  delegateFromLog<T>(log: Pick<SessionLog, 'events' | 'sessionId'>, run: () => T): T;
  setDelegationCeiling(ceiling: DelegationCeiling | undefined): void;
}

/** 圍堵政策插件提供、組裝點消費的服務（設計文件的 `sandbox.mode@1`）。 */
export interface SandboxModeService {
  /**
   * @param thread - 這次組裝的 {@link SandboxPolicyService.thread}。
   * @returns 那條 thread 的那一格；那條 thread 沒掛圍堵政策（沒有圍堵、或沒組到）是 `undefined`。
   */
  forThread(thread: object): SandboxModeHandle | undefined;
}

export const SANDBOX_MODE_SERVICE = 'sandboxMode';
export const SANDBOX_MODE_CONTRACT_VERSION = '1.0.0';
export const SANDBOX_MODE_SERVICE_RANGE = '^1.0.0';
export const sandboxModeToken = defineToken<SandboxModeService>(
  SANDBOX_MODE_SERVICE,
  SANDBOX_MODE_CONTRACT_VERSION,
);

/**
 * 「這次組裝的檔案系統有圍堵」這一格事實的服務名：**有就是有圍堵，沒有就是沒有**。由組裝點經 host 服務交，與
 * {@link SANDBOX_POLICY_SERVICE}（協作者）分開——訊號不能是協作者在不在。
 */
export const FS_CONTAINMENT_SERVICE = 'fsContainment';

/** 圍堵這件事實。**內容只是個標記**：誰在擋、擋在哪是圍堵政策服務的事。 */
export interface FsContainment {
  readonly kind: 'contained-filesystem';
}

export const CONTAINED_FILESYSTEM: FsContainment = { kind: 'contained-filesystem' };

/**
 * 工作區指示檔的候選，**順序就是渲染順序**：先兩個基礎檔，再兩個 local overlay。
 * `@nexus/plugin-agent-instructions` 照它找檔，宿主照它保留共用區裡不准寫的檔名。
 */
export const INSTRUCTION_FILE_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'AGENTS.local.md',
  'CLAUDE.local.md',
] as const;

/**
 * 指示檔放不下時通知行的固定開頭（後面接 `${maxBytes} bytes:`）。三種通知都以它開頭，所以「這一則裡有放不下的檔」看它就認得；
 * `@nexus/plugin-agent-instructions` 寫它，評估讀它。
 */
export const AGENT_INSTRUCTIONS_BUDGET_NOTICE = 'Workspace instruction budget';

declare module '@nexus/core' {
  interface NexusServices {
    /** 圍堵政策的協作者。見 {@link SANDBOX_POLICY_SERVICE}。 */
    sandboxPolicy: SandboxPolicyService;
    /** 檔案系統有圍堵這件事實。見 {@link FS_CONTAINMENT_SERVICE}。 */
    fsContainment: FsContainment;
  }
}
