/**
 * per-thread 的前台講「這幾列在對話裡沒掛上、缺哪個服務」，同一件事只講一次。
 *
 * 知道的有兩邊：對話行程拿得到內核的結果，前台自己重讀清單只有 Cordis 樹的結果。兩邊共用一份「現在缺著的」，
 * 用列 id 加服務名認。對話行程每讀一次清單就交一次整份，沒再提到的算好了，之後又缺會再講。
 *
 * @module
 */

/** 對話裡沒掛上的一列。 */
export interface RowGap {
  readonly id: string;
  /** 缺的服務名；空的是內核不收這一列。 */
  readonly services: readonly string[];
}

/** 一個對話行程最多講這麼多行：內容是它給的，不讓它灌爆日誌。 */
export const MAX_GAP_LINES_PER_PROCESS = 64;
const MAX_PROCESSES = 1024;

/** 只有列 id 與服務名，不帶原因原文。 */
export function describeGap({ id, services }: RowGap): string {
  const line =
    services.length > 0
      ? `${id} 在對話裡沒掛上：缺服務 ${services.join('、')}。有列提供它，下一條新對話就掛得上`
      : `${id} 在對話裡沒掛上：內核不收這一列，它的 manifest 或設定有內核不收的東西`;
  // 名字來自插件的宣告或對話行程的回報，不讓它在日誌裡多出一行。
  return line.replace(/\p{C}/gu, '\uFFFD');
}

const keyOf = (id: string, service: string | null): string => JSON.stringify([id, service]);

const keysOf = ({ id, services }: RowGap): string[] =>
  (services.length > 0 ? services : [null]).map((service) => keyOf(id, service));

export class RowGaps {
  #open = new Set<string>();
  readonly #lines = new Map<string, number>();

  /** 前台自己講過，或正要講一列缺的服務。@returns 還沒講過的那幾個。 */
  claim(id: string, services: readonly string[]): readonly string[] {
    const fresh = services.filter((service) => !this.#open.has(keyOf(id, service)));
    for (const service of fresh) this.#open.add(keyOf(id, service));
    return fresh;
  }

  /** 對話行程 `boot` 讀一次清單的整份結果。@returns 要講的那幾列。 */
  report(boot: string, gaps: readonly RowGap[]): readonly RowGap[] {
    const before = this.#open;
    const fresh = gaps.filter((gap) => keysOf(gap).some((key) => !before.has(key)));
    const told = this.#lines.get(boot) ?? 0;
    const allowed = fresh.slice(0, MAX_GAP_LINES_PER_PROCESS - told);
    if (allowed.length > 0) {
      if (this.#lines.size >= MAX_PROCESSES) this.#lines.clear();
      this.#lines.set(boot, told + allowed.length);
    }
    // 超過上限沒講的不算講過，留給下一個行程的回報。
    const untold = new Set(fresh.slice(allowed.length).flatMap(keysOf));
    const open = gaps.flatMap(keysOf).filter((key) => before.has(key) || !untold.has(key));
    this.#open = new Set(open);
    return allowed;
  }
}
