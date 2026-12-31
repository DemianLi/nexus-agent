/**
 * per-thread 前台的 plugin 對照快照（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §4-3）：
 * thread 在對話行程裡組裝、綁上它掛上的列，`plugin-snapshot.json` 由前台寫，所以前台去問那幾列（`internalThreadPath(id, 'plugins')`）、綁進自己那張表。
 *
 * - **什麼時候問**：監督行程送 `up` 時，與之後每一次轉送拿到回應時，直到問到一份不是空的。磁碟上已有的 thread 在對話行程綁上時
 *   就組裝（`up` 之前）；新的 thread 等第一個會組裝它的請求（開下行、讀歷史、送指令），所以只看過歷史的 thread 也列得出來，同 `single`。
 * - **綁一次**：同一個行程裡一條 thread 只組裝一次，問到之後不再問；行程換了（`up` 換 socket）重問。
 * - `down`：放掉，快照不再列它。
 *
 * @module
 */

import { refusedResponse } from './front-forward.js';
import type { FrontForwarder } from './front-forward.js';
import type { LiveRowBinding } from './plugin-live-versions.js';
import { internalThreadPath } from './wire-handler.js';

/** 綁進前台那張表；回放掉。見 `ThreadPluginReader.bindElsewhere`。 */
export type BindElsewhere = (
  threadId: string,
  bindings: readonly LiveRowBinding[],
  ask: () => Promise<readonly LiveRowBinding[] | undefined>,
) => Promise<() => Promise<void>>;

/** 重問的上限：卡住的對話行程不能擋住整份快照。 */
const REASK_TIMEOUT_MS = 2_000;

export interface FrontPluginBindingsOptions {
  readonly forwarder: FrontForwarder;
  readonly warn?: (message: string) => void;
}

interface Tracked {
  readonly socket: string;
  asking?: Promise<void>;
  release?: () => Promise<void>;
  gone: boolean;
}

function isBinding(value: unknown): value is LiveRowBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { signature?: unknown }).signature === 'string'
  );
}

/** per-thread 前台的 plugin 綁定：跟著監督行程的 `up`／`down` 與每次轉送（{@link FrontPluginBindings.touched}），向對話行程問它綁著的列、綁進前台那張表。 */
export class FrontPluginBindings {
  readonly #forwarder: FrontForwarder;
  readonly #warn: (message: string) => void;
  readonly #threads = new Map<string, Tracked>();
  #bind: BindElsewhere | undefined;
  #closed = false;

  constructor(options: FrontPluginBindingsOptions) {
    this.#forwarder = options.forwarder;
    this.#warn = options.warn ?? (() => {});
  }

  /** 接上綁定的那一支（serve 建好表之後）；沒接之前的 `up` 等接上再問。 */
  bindWith(bind: BindElsewhere): void {
    this.#bind = bind;
    for (const threadId of this.#threads.keys()) this.touched(threadId);
  }

  /** 監督行程說這條 thread 在 `socket` 上。同一個 socket 不重來；換了就放掉舊的再問。 */
  up(threadId: string, socket: string): void {
    if (this.#closed) return;
    const current = this.#threads.get(threadId);
    if (current?.socket === socket) return;
    if (current !== undefined) this.down(threadId);
    this.#threads.set(threadId, { socket, gone: false });
    this.touched(threadId);
  }

  /** 轉送給這條 thread 的請求拿到回應了：還沒綁就問一次。 */
  touched(threadId: string): void {
    const tracked = this.#threads.get(threadId);
    if (
      tracked === undefined ||
      this.#bind === undefined ||
      tracked.release !== undefined ||
      tracked.asking !== undefined
    ) {
      return;
    }
    tracked.asking = this.#ask(threadId, tracked, this.#bind).finally(() => {
      tracked.asking = undefined;
    });
  }

  down(threadId: string): void {
    const tracked = this.#threads.get(threadId);
    if (tracked === undefined) return;
    this.#threads.delete(threadId);
    tracked.gone = true;
    void tracked.release?.();
  }

  /** 收掉：之後的 `up`、`touched` 不理，問到一半的不綁（正在綁的綁完就放）；已經綁上的不放、快照不重寫。只在前台收尾時叫，下一個前台起來時重寫快照。 */
  close(): void {
    this.#closed = true;
    for (const tracked of this.#threads.values()) tracked.gone = true;
    this.#threads.clear();
  }

  async #ask(threadId: string, tracked: Tracked, bind: BindElsewhere): Promise<void> {
    let bindings: readonly LiveRowBinding[];
    try {
      bindings = await this.#bindingsOf(threadId, tracked.socket);
    } catch (error) {
      if (!tracked.gone) {
        this.#warn(
          `[對照快照] 問 thread "${threadId}" 綁著哪幾列失敗，下一次轉送再問：${String(error)}`,
        );
      }
      return;
    }
    // 還沒組裝（這次轉送的路由不建 thread）：下一次轉送再問。
    if (bindings.length === 0 || tracked.gone) return;
    const release = await bind(threadId, bindings, async () => {
      try {
        return await this.#bindingsOf(
          threadId,
          tracked.socket,
          AbortSignal.timeout(REASK_TIMEOUT_MS),
        );
      } catch {
        return undefined;
      }
    });
    if (tracked.gone) await release();
    else tracked.release = release;
  }

  async #bindingsOf(
    threadId: string,
    socket: string,
    signal?: AbortSignal,
  ): Promise<readonly LiveRowBinding[]> {
    const response = await this.#forwarder.forward(
      new Request(`http://localhost${internalThreadPath(threadId, 'plugins')}`, {
        ...(signal !== undefined && { signal }),
      }),
      socket,
    );
    if (!response.ok) {
      throw await refusedResponse(response);
    }
    const body = (await response.json()) as { bindings?: unknown };
    return Array.isArray(body.bindings) ? body.bindings.filter(isBinding) : [];
  }
}
