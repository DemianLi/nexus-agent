/**
 * fs 查找的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1466）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列、挑法由宿主交進來
 *
 * 「行程裡現在有哪幾條 thread 活著、各自的 fs 把手是哪一個」是**宿主的事實**，不是設定檔上的值；所以提供者**不自己保存任何
 * 登記**，只收宿主交進來的一支查找函式。那支函式在 harness 裡是 `@nexus/core` 的 `pickBoundForCall` 套在「活著的那幾筆登記」上
 * ——與會話查找、相容層的 `registry.sessions.forCall` 是同一份挑法，這裡**不再寫一份**。
 *
 * 方法是**自己的屬性、閉包住那支函式**：消費者抓住它之後，提供者那一列卸載了仍能問。
 *
 * @module
 */

import type { FsLookup, FsService } from './index.js';

/** 持有宿主的挑法。 */
export class FsLookupSource {
  readonly forCall: (invocation: unknown) => FsLookup;
  readonly forThread: (threadId: string) => FsService | undefined;
  readonly hasContainment: () => boolean;

  /**
   * @param lookup - 宿主的挑法：拿到這次呼叫的 config，回 {@link FsLookup}。**每次呼叫都問它**，不快取結果。
   * @param forThread - 宿主的精確查找（#1774）：依 root 會話 id 找那條 thread 的把手，找不到是 `undefined`。**每次呼叫都問它**。省略＝一律找不到。
   * @param contained - 這個行程有沒有圍堵（#1774，前身是 1.2.0 的行程級 `workspaceRoot`），由宿主交進來。行程級、不隨 thread 變，所以建構時定死。
   */
  constructor(
    lookup: (config: unknown) => FsLookup,
    forThread: (threadId: string) => FsService | undefined = () => undefined,
    contained = false,
  ) {
    this.forCall = (invocation) => lookup(invocation);
    this.forThread = (threadId) => forThread(threadId);
    this.hasContainment = () => contained;
  }
}
