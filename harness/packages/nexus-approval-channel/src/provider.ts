/**
 * 答題管道的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1458）。
 *
 * ## 行程級、一列、值由宿主交進來
 *
 * 管道不是設定，是**入口的事實**：serve 有人在、CLI 沒有（`HEADLESS_APPROVALS`）、沒有樹的組裝則看那一次組裝自己提供的
 * `channel`。所以提供者**不推導**，只收宿主交進來的值（{@link ApprovalChannelHolder} 的建構參數）：推導的那一支
 * （`@nexus/core` 的 `deriveApprovalChannel`）只有一個，宿主在組裝點與建樹的地方都呼叫它。
 *
 * @module
 */

import type { ApprovalChannel } from './index.js';

/** 持有這個行程的預設管道。 */
export class ApprovalChannelHolder {
  /** 交出去的管道（宿主的測試與稽核讀它）；`undefined` 是宿主沒有指定答題者。 */
  readonly channel: ApprovalChannel | undefined;
  readonly current: () => ApprovalChannel | undefined;

  /**
   * @param channel - 這個行程的預設管道，由宿主推導後交進來；`undefined` 是宿主沒有指定答題者（消費者在呼叫當下拒絕）。
   *   **複製一份凍結的**：之後呼叫端改它不影響已經交出去的值。
   */
  constructor(channel: ApprovalChannel | undefined) {
    const frozen = channel === undefined ? undefined : Object.freeze({ ...channel });
    this.channel = frozen;
    this.current = () => frozen;
  }
}
