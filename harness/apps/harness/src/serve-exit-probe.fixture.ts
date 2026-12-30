/**
 * 經看守程式起的 serve 是「自己以某個碼結束」還是「被訊號殺掉」：看守程式把被 `SIGINT` 殺掉也回 130，
 * 只看它的結束碼分不出來。
 */

/**
 * 放在 `--import` 後面：serve 自己結束時在 stderr 印出結束碼；被訊號殺掉就什麼都不印。只裝在主執行緒：worker 執行緒會繼承 `--import`，
 * 啟動途中被收掉的那一個會印出自己的 1，不是 serve 的。
 */
export const EXIT_PROBE =
  'data:text/javascript,import{writeSync}from"node:fs";import{isMainThread}from"node:worker_threads";if(isMainThread)process.on("exit",(code)=>writeSync(2,"\\nSERVE-EXIT:"+code+"\\n"))';

/** @returns serve 自己結束時的碼；沒印（被訊號殺掉）回 `undefined`。 */
export function ownExitCode(stderr: string): number | undefined {
  const code = /^SERVE-EXIT:(\d+)$/mu.exec(stderr)?.[1];
  return code === undefined ? undefined : Number(code);
}
