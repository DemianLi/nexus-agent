/**
 * 收尾的擁有者（[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：背景清掃這類「起了之後要在收尾時等它收斂」的東西，原本掛在
 * Cordis 根的 `ctx.effect` 上。組合模式不經 Cordis，所以它們改收一個 {@link ShutdownOwner}：single 模式用 {@link cordisShutdownOwner}（行為不變），
 * 組合模式用宿主自己的 {@link HostShutdown}。
 *
 * @module
 */

import type { Context } from '@nexus/cordis';

/** 登記一個收尾時要跑的動作。 */
export interface ShutdownOwner {
  /**
   * @param label - 診斷用的名字。
   * @param dispose - 收尾時呼叫；回的 promise 完成才算收完。
   */
  own(label: string, dispose: () => void | Promise<void>): void;
}

/** 宿主自己的收尾清單：先登記的後收，一個失敗不擋後面的，全部收完才把失敗一起拋。 */
export class HostShutdown implements ShutdownOwner {
  readonly #disposers: { readonly label: string; readonly dispose: () => void | Promise<void> }[] =
    [];
  #closed = false;

  own(label: string, dispose: () => void | Promise<void>): void {
    if (this.#closed) throw new Error(`收尾已經開始，不能再登記 ${label}`);
    this.#disposers.push({ label, dispose });
  }

  /** 逆序收掉每一個；叫幾次都一樣（第二次沒有東西可收）。 */
  async dispose(): Promise<void> {
    this.#closed = true;
    const failures: unknown[] = [];
    for (const { label, dispose } of this.#disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        failures.push(new Error(`${label} 收尾失敗`, { cause: error }));
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, '收尾有失敗');
  }
}

/** single 模式：登記在 Cordis 根的 effect 上，根卸載時跑。 */
export function cordisShutdownOwner(ctx: Context): ShutdownOwner {
  return {
    own(label, dispose) {
      ctx.effect(function* () {
        yield async () => {
          await dispose();
        };
      }, label);
    },
  };
}
