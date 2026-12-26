/**
 * 測試用的假主機名：`.invalid` 與 `.test`（RFC 6761 保留，永遠沒有位址）在這個行程內直接回「找不到」，
 * 不問機器的名稱解析，直連假主機的請求快慢才不隨機器走。其他主機名照原樣解析。
 *
 * 換的是 `dns.lookup`：`net` 每次連線當下讀它，undici 與內建 `fetch` 的連線都經過。只管同一個行程。
 *
 * @module
 */

import dns from 'node:dns';

/**
 * @returns `asked` 是被問過的假主機名，照順序（直連過誰看這裡）；`restore` 換回原本的 `dns.lookup`。
 */
export function answerFakeHostNames(): { readonly asked: string[]; restore: () => void } {
  const real = dns.lookup;
  const asked: string[] = [];
  const fake = (...args: unknown[]): void => {
    const hostname = String(args[0]);
    if (!/\.(invalid|test)$/.test(hostname)) {
      Reflect.apply(real, dns, args);
      return;
    }
    asked.push(hostname);
    const callback = args.at(-1) as (error: Error) => void;
    const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    process.nextTick(callback, Object.assign(error, { code: 'ENOTFOUND', hostname }));
  };
  dns.lookup = fake as unknown as typeof dns.lookup;
  return {
    asked,
    restore: () => {
      dns.lookup = real;
    },
  };
}
