/**
 * `@nexus/commands`：人打的斜線命令這個接縫的**定義套件**（決議 §3-4 第 16 條，定義套件、實作、消費者三角色分開；
 * [#1456](https://github.com/DemianLi/nexus-agent/issues/1456)，Part of #1385）。形狀照 `@nexus/tools`、`@nexus/projections`。
 *
 * 一個能力接縫由三個角色組成：
 *
 * | 角色 | 是誰 | 依賴什麼 |
 * | --- | --- | --- |
 * | 定義 | 這個套件的主入口：token、介面、契約版本，與命令定義的型別 | `@nexus/sdk`，與 `@nexus/core` 的**型別**（見下） |
 * | 提供者 | 樹上一列，行程級的命令登記處：同一個套件的另一個入口 `@nexus/commands/provider`，由宿主（`harness/apps/harness`）掛一列 | 這個套件、`@nexus/sdk`、`@nexus/core` 的 `normalizeCommandDefinition` |
 * | 消費者 | 想登記命令的插件，今天是 `feedback` | **只有這個套件**與 `@nexus/sdk`，永不 import 提供者與執行器 |
 *
 * ## 登記與執行同一邊（#3529，base-scope T6）
 *
 * | 入口 | 管什麼 | 誰 import |
 * | --- | --- | --- |
 * | `@nexus/commands`（這裡） | **接縫的定義**：型別、token、`command/run`／`command/done` 兩顆事件的宣告 | 登記命令的插件、宿主的樹 |
 * | `@nexus/commands/provider` | **登記**：行程級登記處、重名怎麼擋 | 宿主的樹 |
 * | `@nexus/commands/executor` | **執行**：解析一行輸入、查命令（`find`）、寫兩顆事件、呼叫 handler | 兩個發派入口（REPL、wire handler） |
 *
 * 兩顆事件的配對檢查在 `@nexus/plugin-commands/invariant`。
 *
 * 兩個發派入口交給執行器的是**每條 thread 的 `registry.commands`**，不是樹上的登記處：宿主把樹上登記的命令折進那一張
 * registry（`harness/apps/harness` 的 `registerFolded`），相容層的命令也直接寫在那裡。執行器只要它的 `find`。
 *
 * ## 偏離登記：這個定義套件相依 `@nexus/core` 的型別（照 `@nexus/projections` 的 #1421 Q2 (a)）
 *
 * `CommandDefinition.handler` 的簽名用到 `CommandInvocation`，後者帶著 `SessionLog` 與 `AttachmentRef`——它們都活在
 * `@nexus/core`。把核心抽出來是橫跨整個核心的一刀（#1421 Q2 (b)），
 * 這裡不做。所以命令的型別**留在 `@nexus/core`，由這個套件單向轉出**：
 *
 * - 相依是單向的：這個套件相依 `@nexus/core`，core 不 import 這個套件。插件只 import 這個套件，所以 lint 與決議第 17 條在
 *   插件那一側成立。
 * - **`@nexus/core` 放 `peerDependencies`，`devDependencies` 留 `workspace:*`**（#1421 PM 決策 3）。
 * - **撤除條件**：併入 #1421 Q2 (b)——SDK 與定義套件要發布到私有 registry 之前，型別的實作搬進定義套件。
 *
 * 介面只放今天有消費者的東西（`packages/AGENTS.md`「Require a current owner and need」）：沒有 `ScopedLayers`、
 * `commands/change` 通知與 `definitionId`（`@nexus/core` 的 `CommandRegistrationPoint` 檔頭已登記為什麼不做）。
 *
 * @module
 */

import type { CommandDefinition, CommandDescriptor } from '@nexus/core';
import { defineToken } from '@nexus/sdk';

export type {
  AttachmentRef,
  CommandDefinition,
  CommandDescriptor,
  CommandInputDescriptor,
  CommandInvocation,
  CommandResult,
} from '@nexus/core';

/** 契約版本（semver）。介面破壞性改動跳 major，消費者的 `inject` 範圍擋下不相容的提供者。 */
/**
 * 契約版本（semver）。
 *
 * - `1.1.0`（#1516）：`CommandDefinition`／`CommandDescriptor` 多一個**選配**的 `runWhileBusy`（忙的時候也放行的呼叫字面值）。
 *   加欄位、舊的登記者與消費者照舊，所以升 minor；要宣告它的命令（`goal`）把範圍收緊到 `^1.1.0`，舊版提供者不認這一格，
 *   靜靜丟掉的話 `/goal pause` 在跑著時就永遠打不動。
 * - `1.2.0`（#3529）：`CommandRegistry` 多一個 `find(name)`。加方法、舊的消費者照舊，所以升 minor。組合模式葉子的
 *   `commands` handle **不給** `find`（命令的執行在底座，葉子只登記與列出）。
 */
export const COMMANDS_CONTRACT_VERSION = '1.2.0';

/** 命令登記處。 */
export interface CommandRegistry {
  /**
   * 登記一個命令。
   *
   * 登記就是 effect：登記者那一列卸載時登記處自己撤掉，不靠呼叫者記得呼叫回傳的 disposer。
   *
   * - **中繼資料當場驗**：規則同 `@nexus/core` 的 `normalizeCommandDefinition`（名字的形狀、描述非空、handler 是函式、
   *   `input.hint` 非空、`runWhileBusy` 若有要是非空字面值的陣列）。
   * - **同一個名字只收一次**，不論是同一列登記兩次還是兩列各登記一次：後登記的那一列在這裡拋，掛上它的那一列掉在 `apply`
   *   階段（#1456 Q5 (a)：同一層重名就拋）。
   *
   * @param definition - 命令名、描述、可選的輸入提示與 handler。
   * @returns 只撤銷這一次登記的冪等 disposer。
   * @throws 中繼資料不合格，或同一個名字已經由別列登記過。
   */
  register(definition: CommandDefinition): () => void;
  /** 目前登記的命令，**依名字排序**、不帶 handler；回傳的是快照。 */
  list(): readonly CommandDescriptor[];
  /**
   * 解析一個命令名。
   *
   * @param name - 不帶斜線的命令名。
   * @returns 那一筆驗過、凍過的定義（含 handler），沒有時是 `undefined`。
   */
  find(name: string): CommandDefinition | undefined;
}

/** `commands` 服務的 token。 */
export const commandsToken = defineToken<CommandRegistry>('commands', COMMANDS_CONTRACT_VERSION);

declare module '@nexus/core' {
  interface SessionEventMap {
    /**
     * 一個解析得出來的斜線命令進了它的 handler。**只記日誌，永遠不進模型**。
     *
     * 與 `command/done` 靠 `commandId` 配對，形狀同 `tool/call`↔`tool/result`
     * （那一對宣告在 `@nexus/core` 的 `session-log.ts`，模型的工具呼叫記在那裡）。
     * `name` 與 `args` 是 `parseCommand` 自己的切分（命令名，以及**含分隔空白的原文**），
     * 所以讀日誌的人不必再解析一次。
     *
     * **收不下的行不記**：語法不符或名字不認得的，從來沒進過 handler，日誌裡不留痕跡。
     *
     * **`args` 是使用者原話，而它會原樣進遙測**——協調器一律鏡像每一顆事件（見
     * `session-telemetry-coordinator.ts`）。
     *
     * **命令宣告 `recordInput: false` 時整個不放 `args`**：那段輸入由命令自己的 domain 事件
     * 帶著，這裡再記一次就是同一段話在日誌裡出現兩次。今天只有 `/feedback` 這樣宣告
     * （[#278](https://github.com/DemianLi/nexus-agent/issues/278)）；v8 以前每一顆都帶這一格。
     */
    'command/run': {
      readonly commandId: string;
      readonly name: string;
      readonly args?: string;
      readonly source: { readonly kind: 'user' };
    };
    /**
     * 配對的那次執行落定了。handler 拋錯或被中止都落成 `kind: 'error'`。
     *
     * **`text` 沒話說的時候要整個不放這個 key，不能放 `undefined`**——`snapshotJsonValue`
     * 對 `undefined` 是當場拋的，而它拋的時候整筆不算，等於這次執行在日誌裡沒有落定。
     */
    'command/done': {
      readonly commandId: string;
      readonly kind: 'success' | 'error';
      readonly text?: string;
    };
  }
}
