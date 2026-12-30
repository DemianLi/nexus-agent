import type { EventName, EventRegistrationPoint, Events } from '@nexus/core';

import { tolerateExpiry } from './expired-handle.js';
import type { SubscriptionContribution } from './plugin-contributions.js';
import { rowIdOf, treeId } from './plugin-host.js';
import type { TreeInput } from './plugin-host.js';

/**
 * 收回一筆訂閱的原因：`row` 是那一列卸載（換設定、依賴換了、停用、拿掉都會走到），`plugin` 是插件自己退訂。
 */
export type SubscriptionEnd = 'row' | 'plugin';

export type EndSubscription = (by: SubscriptionEnd) => void;

/** 那一列的 handle 會過期（組合模式）：`row` 是那一列的 `signal`，`log` 是撤掉過期監聽時記的那一行。 */
export interface ListenerExpiry {
  readonly row: AbortSignal;
  readonly log: (line: string) => void;
}

interface Subscription {
  readonly source: string;
  readonly name: EventName;
  readonly listener: Events[EventName];
  readonly expiry: ListenerExpiry | undefined;
  /** 插件自己退訂了：還沒掛上的對話也不再掛。 */
  withdrawn: boolean;
}

interface Attachment {
  readonly subscription: Subscription;
  readonly undo: () => void;
}

/** 一列從啟用到停用（或拿掉）的一段。中間換幾次設定都是同一段；停用後再啟用是新的一段。 */
class EnabledSpan {
  readonly attachments = new Set<Attachment>();
  #ended = false;

  attach(subscription: Subscription, events: EventRegistrationPoint): () => void {
    if (this.#ended || subscription.withdrawn) return () => undefined;
    const { source, name, listener, expiry } = subscription;
    const guarded =
      expiry === undefined
        ? listener
        : tolerateExpiry(name, listener, expiry.row, (error) => {
            if (!this.#detach(attachment)) return;
            expiry.log(
              `[葉子薄層] ${rowIdOf(source)} 換掉之後留在開著的對話上的 ${name} 監聽拿到過期的 handle，從那條對話撤掉：${error.message}`,
            );
          });
    const attachment: Attachment = { subscription, undo: events.on(name, guarded) };
    this.attachments.add(attachment);
    return () => void this.#detach(attachment);
  }

  withdraw(subscription: Subscription): void {
    for (const attachment of [...this.attachments]) {
      if (attachment.subscription === subscription) this.#detach(attachment);
    }
  }

  end(): void {
    this.#ended = true;
    for (const attachment of [...this.attachments]) this.#detach(attachment);
  }

  /** @returns 這一次才撤的。 */
  #detach(attachment: Attachment): boolean {
    if (!this.attachments.delete(attachment)) return false;
    attachment.undo();
    return true;
  }
}

/**
 * 一棵樹上各列的事件訂閱，以及它們掛在哪些對話上。兩種行程模型的樹共用。
 *
 * - **列卸載但清單上還啟用**（換設定、依賴換了、設定驗不過或模組這一次載不進來）：之後組的對話用新列的；已經拿到舊列快照的對話（開著的、組裝到一半的）
 *   沿用舊的，直到那條對話收掉。
 * - **清單停用或拿掉那一列**（{@link sync}）：掛著的全部撤掉，換設定留下的也撤；手上的快照之後也掛不上。再啟用不接回來。
 *
 * - **留下的監聽拿到過期的 handle**：只從那條對話撤掉這一筆、記一行，事件照走（{@link tolerateExpiry}）。
 *
 * 卸載了的訂閱只由還開著的對話那一筆掛載留著，對話收掉就沒有了。
 */
export class RowSubscriptions {
  readonly #registered = new Set<Subscription>();
  readonly #spans = new Map<string, EnabledSpan>();
  #modules: ReadonlyMap<string, string> = new Map();

  /** 照這一份清單結束不再啟用的列。同一個 id 換了模組是另一顆插件，舊的算拿掉。 */
  sync({ rows, unloadable = [] }: Pick<TreeInput, 'rows' | 'unloadable'>): void {
    const enabled = rows.filter((row) => !row.disabled || row.configRejected === true);
    const modules = new Map([...enabled, ...unloadable].map((row) => [treeId(row.id), row.module]));
    for (const [source, span] of this.#spans) {
      if (modules.has(source) && modules.get(source) === this.#modules.get(source)) continue;
      this.#spans.delete(source);
      span.end();
    }
    this.#modules = modules;
  }

  add(
    source: string,
    name: EventName,
    listener: Events[EventName],
    expiry?: ListenerExpiry,
  ): EndSubscription {
    const subscription: Subscription = { source, name, listener, expiry, withdrawn: false };
    this.#registered.add(subscription);
    return (by) => {
      this.#registered.delete(subscription);
      if (by === 'row') return;
      subscription.withdrawn = true;
      this.#spans.get(source)?.withdraw(subscription);
    };
  }

  /** 這一列現在的訂閱，給正在組的那條對話拿快照。 */
  contributionsOf(source: string): readonly SubscriptionContribution[] {
    const span = this.#spans.get(source) ?? new EnabledSpan();
    this.#spans.set(source, span);
    return this.#of(source).map((subscription) => ({
      attach: (events) => span.attach(subscription, events),
    }));
  }

  /** 這一列現在訂閱的事件名（診斷與測試用）。 */
  namesOf(source: string): readonly string[] {
    return this.#of(source).map((subscription) => subscription.name);
  }

  /** 這一列掛在對話上的監聽有幾筆，含換設定留下的（診斷與測試用）。 */
  attachedOf(source: string): number {
    return this.#spans.get(source)?.attachments.size ?? 0;
  }

  #of(source: string): readonly Subscription[] {
    return [...this.#registered].filter((subscription) => subscription.source === source);
  }
}
