/**
 * 上游 `FiberState` 的值（harness/vendor/cordis/src/fiber.ts）。它是 `const enum`，nexus 開了 `verbatimModuleSyntax`，
 * 從宣告檔讀它會 TS2748，所以照值抄一份（`measure/cordis-1386/tree.ts` 同一個理由）。
 */
export const FIBER_STATE = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const;

/**
 * 那一列真正的 Fiber。上游 `Entry.fiber` 存的是 `registry.plugin()` 回的 PromiseLike 包裝，
 * 要比身分得取 `.ctx.fiber`。
 */
export function fiberOf<F>(
  loader: { resolve(row: string): { fiber?: { ctx: { fiber: F } } | undefined } },
  row: string,
): F | undefined {
  return loader.resolve(row).fiber?.ctx.fiber;
}

/**
 * 一顆 fiber 還在等哪些服務：`inject` 裡有、但全域找不到（或不是 ACTIVE）的那幾個。
 * 啟動結算與一致性套件用同一個定義（`startup-audit.ts` 的 `auditTreeEntries` 是同一行）。
 */
export function missingServices(fiber: {
  readonly inject: object;
  readonly ctx: { get(name: string): unknown };
}): string[] {
  return Object.keys(fiber.inject).filter((name) => fiber.ctx.get(name) === undefined);
}
