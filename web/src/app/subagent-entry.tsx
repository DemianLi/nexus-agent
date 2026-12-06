import { Entry as TranscriptEntry } from '@/features/transcript';
import type { ConversationEntry } from '@nexus/wire';

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/** 背景子代理自己的對話裡一則項目的畫法：同主對話（`Transcript` 的 `Entry`），不給評分。 */
export function renderSubagentEntry(entry: ConversationEntry) {
  return <TranscriptEntry entry={entry} subagentNames={NO_NAMES} />;
}
