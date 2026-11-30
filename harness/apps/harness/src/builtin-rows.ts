/**
 * 內建列的 id，**照建的順序**。只有樹有的兩列不在這裡：`include`（讀出貨的 `cordis.yml`）與 `session-durability`
 * （只在清單掛著落盤時才有）。
 */
export const BUILTIN_ROW_IDS = [
  'tools',
  'projections',
  'skill-sources',
  'commands',
  'approval-channel',
  'session-lookup',
  'fs',
  'pre-step',
] as const;

export type BuiltinRowId = (typeof BUILTIN_ROW_IDS)[number];
