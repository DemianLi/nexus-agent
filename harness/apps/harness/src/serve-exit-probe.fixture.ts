/**
 * 經看守程式起的 serve 是「自己以某個碼結束」還是「被訊號殺掉」：看守程式把被 `SIGINT` 殺掉也回 130，
 * 只看它的結束碼分不出來。
 */

/** 放在 `--import` 後面：serve 自己結束時在 stderr 印出結束碼；被訊號殺掉就什麼都不印。 */
export const EXIT_PROBE =
  'data:text/javascript,import{writeSync}from"node:fs";process.on("exit",(code)=>writeSync(2,"\\nSERVE-EXIT:"+code+"\\n"))';

/** @returns serve 自己結束時的碼；沒印（被訊號殺掉）回 `undefined`。 */
export function ownExitCode(stderr: string): number | undefined {
  const code = /^SERVE-EXIT:(\d+)$/mu.exec(stderr)?.[1];
  return code === undefined ? undefined : Number(code);
}
