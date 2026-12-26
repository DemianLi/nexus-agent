/** 測試起中間行程時放在 `node` 引數最前面：起它的行程不在了，它自己結束（`exit-with-parent.mjs`）。 */

const PRELOAD = new URL('./exit-with-parent.mjs', import.meta.url).href;

export const exitWithParentArgv = (): string[] => [
  '--import',
  `${PRELOAD}?parent=${String(process.pid)}`,
];
