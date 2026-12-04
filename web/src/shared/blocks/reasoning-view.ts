/**
 * 推理列要的幾個判斷（[#527](https://github.com/DemianLi/nexus-agent/issues/527)）。資料由 `@nexus/wire` 的
 * `AiEntry.reasoning` 帶來，即時與重新整理後同形狀（#562）；這裡只決定畫什麼。
 *
 * @module
 */

import type { AiEntry } from '@nexus/wire';

/** 這則要不要畫推理列：沒有推理、或推理只有空白，都當作沒有。 */
export function visibleReasoning(entry: AiEntry): string | undefined {
  const { reasoning } = entry;
  return reasoning === undefined || reasoning.trim() === '' ? undefined : reasoning;
}

/**
 * 推理還在長：這則還在吐字、正文還沒開始（只有空白不算開始）。正文一開始，推理就算講完了。
 *
 * 推理與正文在線上可能交錯（#527 量過 `text → reasoning → text`），交錯時正文已經開始，這裡照樣算講完。
 */
export function reasoningRunning(entry: AiEntry): boolean {
  return entry.streaming && entry.text.trim() === '';
}

/**
 * 「思考了 N 秒」的 N（[#3020](https://github.com/DemianLi/nexus-agent/issues/3020)）；算不出思考花多久就是 `undefined`。
 *
 * 線上沒有「推理講完」的時刻，只有整則回覆的起訖（`AiEntry.startedAt`／`settledAt`）。所以只有**只想沒說話**的那一步算得出來；
 * 有正文的回覆，起訖包含寫答案的時間，不給。重播的起點是模型呼叫開始、即時是第一個字（見 `AiEntry.startedAt`），
 * 同一則重新整理後秒數可能變大。起訖相同（沒記呼叫起點的舊日誌）也不給。
 */
export function reasoningSeconds(entry: AiEntry): number | undefined {
  const { startedAt, settledAt } = entry;
  if (entry.streaming || entry.text.trim() !== '') return undefined;
  if (startedAt === undefined || settledAt === undefined || settledAt <= startedAt)
    return undefined;
  return Math.max(1, Math.round((settledAt - startedAt) / 1000));
}
