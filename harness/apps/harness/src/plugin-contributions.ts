/**
 * 一顆函式插件在樹上登記的東西的形狀：**十二格，每一種接縫一格，只在這裡宣告一次**（#3346）。
 *
 * 樹（`plugin-tree.ts` 的 `#verdictOf` 與四支 `#assign*`）與沒有樹的路徑（`mountDetached`）各自產生一份
 * {@link RowContributions}，折疊處（`plugin-config.ts` 的 `registerFolded`）把它折進一條 thread 的 registry。
 * 加一格只改這裡：兩個產生者的字面值少一格、折疊的步驟沒有人宣告消費它，都編不過。
 *
 * 這個檔只 import 型別，不 import Cordis，也不 import 任何提供者模組：形狀是資料，不依任何一個提供者。
 *
 * @module
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import type { PreStepListener } from '@nexus/agent-loop';
import type { CommandDefinition, ProjectionUnit, SessionInstaller } from '@nexus/core';
import type { SystemPromptAssembly } from '@nexus/system-prompt';
import type { FoldedThreadSource } from '@nexus/tool-adapter';
import type { ToolGateListener, ToolRegisterOptions, ToolResultListener } from '@nexus/tools';

/** 樹上某一列提供、宿主取到的服務：服務名與當下取到的值（Cordis 的 traceable proxy，列卸載之後仍能呼叫）。 */
export interface HostService {
  readonly name: string;
  readonly value: unknown;
}

/** 一位 `agent/pre-step` listener 登記的名字與 listener（登記者那一列由來源分好，不在這裡）。 */
export interface PreStepContribution {
  readonly name: string;
  readonly listener: PreStepListener;
}

/**
 * 一列在樹上登記的東西，**每一種接縫一格**（#1421）。每一格的值都照那一列登記的順序（`projections` 另有挑法，見它自己的說明）。
 * 折進這條 thread 的順序與每一格走的通道寫在 `plugin-config.ts` 的 `FOLD_STEPS`，與 `docs/plugin-contract.md` 〈接進清單〉的「折進 thread 的順序」那一條。
 */
export interface RowContributions {
  /** 登記者就是這一列的工具。 */
  readonly tools: readonly StructuredToolInterface[];
  /**
   * 這一列登記工具時帶的註冊選項（#1458 Q3）：`rootOnly`、`outputSchema`。**只有帶了選項的工具才有一格**，沒帶的不在裡面。
   * 折進這條 thread 的 registry 時跟著工具一起交給註冊點——宿主不認得選項的語意，原樣轉交。
   */
  readonly toolOptions: ReadonlyMap<StructuredToolInterface, ToolRegisterOptions>;
  /**
   * 這一列登記的核准閘門監聽（#1466 Q1 (a)，`@nexus/tools` 1.2.0 的 `gate`）。折進這條 thread 的 registry 時一條一條交給
   * `registry.approvals.gate`——來源登記成這一列的 id，所以 `approval-gate-order.test.ts` 看到的層一來源仍是
   * `submit-record (submit-record)`。
   */
  readonly gates: readonly ToolGateListener[];
  /**
   * 這一列登記的 `tools/result` 觀察者（#1469，`@nexus/tools` 1.3.0 的 `onResult`）。折進這條 thread 的 registry 時一條一條交給
   * `registry.events.on('tools/result', …)`：派發的時機與次序（`tool/call` → 觀察者 → `tool/result`）仍是核心圍堵的，
   * 這一層只決定「誰聽」。工具與觀察者在同一個折疊裡進同一條 thread，所以之後列被卸載也不影響已開著的 thread。
   */
  readonly resultListeners: readonly ToolResultListener[];
  /**
   * 這一列登記的 `agent/pre-step` listener（#1474，`@nexus/agent-loop` 1.0.0 的 `preStep`）。折進這條 thread 的 registry 時一位建一顆
   * middleware（`registry.middleware.use`，不帶位置旗標，所以落點就是這一列在清單上的位置）：建法在 `pre-step-middleware.ts`，
   * 日誌用這條 thread 自己的 `registry.sessions`。
   */
  readonly preSteps: readonly PreStepContribution[];
  /**
   * 這一列登記的會話參與者（#1491，`@nexus/session` 1.1.0 的 `join`）。折進這條 thread 的 registry 時一位一位交給
   * `registry.sessions.join`，**位置就是這一列在清單上的位置**（橋接列的 `apply` 照清單順序被叫）：日誌上事件的相對順序靠它。
   */
  readonly participants: readonly SessionInstaller[];
  /**
   * **這一列負責折進這條 thread 的**投影單元（#1421）。樹上：登記者是這一列、而且這一列是那個 key 目前還活著的第一個登記者
   * （同一個 key 由兩列共用時，每個 key 只交給其中一列，這條 thread 的登記處才不會撞上它自己的重複拒絕）；沒有樹的路徑：
   * 來源含這一列的都給。
   */
  readonly projections: readonly ProjectionUnit[];
  /**
   * 這一列登記的技能來源路徑（#1446）。`sources` 依序即優先序（後面的來源贏過前面的同名 skill）。
   * 技能來源不共用：同一個目錄兩列登記，後者在提供者那裡就拒絕（Q3 (a)），所以每條路徑只會屬於一列。
   */
  readonly skillSources: readonly string[];
  /** 這一列登記的命令定義（#1456）。同一個名字只會屬於一列：後登記的在提供者那裡就拒絕（Q5 (a)）。 */
  readonly commands: readonly CommandDefinition[];
  /**
   * 這一列提供、宿主取到的服務（#1456）：歸屬（`.provider`）是這一列、契約版本在宿主要的範圍裡。**每一格是組 thread
   * 時取的快照**——列之後卸載，開著的 thread 手上的這一份仍能呼叫（服務的方法不碰 `this.ctx`）。
   */
  readonly services: readonly HostService[];
  /**
   * 這一列提供的 `systemPrompt` 服務在**組 thread 的臨界區裡**取的快照（#1477）：各段原文與已登記的變數名，**純資料**。
   * 只有 manifest 宣告提供它的列才有（`undefined` 代表這一列不是它的提供者）。活的服務不外漏，也不折進 `registry.services`
   * （相容層的插件拿到行程級的活服務就能呼叫 `section()`，段會跨 thread 越疊越多）：折進 thread 的是一顆
   * `nexusSystemPrompt` middleware（`{ last: true }`），用快照渲染。
   */
  readonly systemPrompt: SystemPromptAssembly | undefined;
  /** 這一列登記的逐條 thread 的工具來源（#2533），照登記順序；組 thread 時由宿主依序 await。 */
  readonly threadSources: readonly FoldedThreadSource[];
}

/** 十二格的名字。 */
export type ContributionKey = keyof RowContributions;
