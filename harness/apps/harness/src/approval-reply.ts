/** `input.respond` 的回答裡第一個決定的 `type`；一顆中斷的結局只看它。回答的形狀不對是 `undefined`。 */
export function firstDecisionType(response: unknown): unknown {
  return (response as { decisions?: { type?: unknown }[] } | null)?.decisions?.[0]?.type;
}
