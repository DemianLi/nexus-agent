import type { StructuredToolInterface } from '@langchain/core/tools';
import type { PreStepListener } from '@nexus/agent-loop';
import type {
  CommandDefinition,
  EventRegistrationPoint,
  ProjectionUnit,
  SessionInstaller,
} from '@nexus/core';
import type { SystemPromptAssembly } from '@nexus/system-prompt';
import type { FoldedThreadSource } from '@nexus/tool-adapter';
import type { ToolRegisterOptions, ToolResultListener } from '@nexus/tools';
import type { ToolGate } from '@nexus/tools/provider';

/** 樹上某一列提供、宿主取到的服務：服務名與當下取到的值（Cordis 的 traceable proxy，列卸載之後仍能呼叫）。 */
export interface HostService {
  readonly name: string;
  readonly value: unknown;
}

export interface PreStepContribution {
  readonly name: string;
  readonly listener: PreStepListener;
}

/** 一列的一位事件訂閱。列撤掉時，掛過的每條 thread 都撤下來。 */
export interface SubscriptionContribution {
  /**
   * 掛到一條 thread 的匯流排；列已經撤掉就不掛。
   *
   * @returns thread 收掉時叫的撤除。
   */
  attach(events: EventRegistrationPoint): () => void;
}

/**
 * 一列在樹上登記的東西，**每一種接縫一格**（#1421）。陣列格照那一列登記的順序；`projections` 另有挑法、`services` 照宿主取的服務表的順序。
 */
export interface RowContributions {
  /** 登記者就是這一列的工具。 */
  readonly tools: readonly StructuredToolInterface[];
  /**
   * 這一列登記工具時帶的註冊選項（#1458 Q3）：`rootOnly`、`outputSchema`。**只有帶了選項的工具才有一格**，沒帶的不在裡面。
   */
  readonly toolOptions: ReadonlyMap<StructuredToolInterface, ToolRegisterOptions>;
  /** 這一列登記的核准閘門（`@nexus/tools` 的 `gate` 或 `gateRules`），照登記順序。 */
  readonly gates: readonly ToolGate[];
  /** 這一列登記的 `tools/result` 觀察者（#1469，`@nexus/tools` 1.3.0 的 `onResult`）。 */
  readonly resultListeners: readonly ToolResultListener[];
  /** 這一列的事件訂閱（組合模式下 v2 列的 `events.on`）。 */
  readonly subscriptions: readonly SubscriptionContribution[];
  /** 這一列登記的 `agent/pre-step` listener（#1474，`@nexus/agent-loop` 1.0.0 的 `preStep`）。 */
  readonly preSteps: readonly PreStepContribution[];
  /** 這一列登記的會話參與者（#1491，`@nexus/session` 1.1.0 的 `join`）。 */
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
  /** 這一列登記的 `memory` 來源（組合模式下 v2 列的 `memory.addSource`），照登記順序。 */
  readonly memorySources: readonly string[];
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
   * （相容層的插件拿到行程級的活服務就能呼叫 `section()`，段會跨 thread 越疊越多）。
   */
  readonly systemPrompt: SystemPromptAssembly | undefined;
  /** 這一列登記的逐條 thread 的工具來源（#2533）；組 thread 時由宿主依序 await。 */
  readonly threadSources: readonly FoldedThreadSource[];
}

export type ContributionKey = keyof RowContributions;
