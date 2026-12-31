import type {
  ConversationOutcome,
  ConversationOwner,
  ConversationRating,
  ConversationSearchUnavailable,
  TurnLabelStatus,
  TurnTopic,
} from '@nexus/wire';
import { OTHER_TOPIC_ID, OTHER_TOPIC_LABEL, UNLABELED_LABEL } from '@nexus/wire';

import type { SearchFailure } from '@/features/conversation-search/api';

export const SEARCH_COPY = {
  heading: '對話檢索',
  loadingPage: '正在讀取…',
  form: '檢索條件',
  user: '使用者帳號',
  keyword: '關鍵字',
  topics: '標籤',
  unlabeled: UNLABELED_LABEL,
  outcomes: '結果',
  statuses: '答了沒',
  ratings: '評分',
  owners: '擁有者種類',
  submit: '查詢',
  searching: '正在查詢…',
  results: '檢索結果',
  empty: '沒有符合的題目。',
  onlyReadable: '只搜尋你有權限查看的對話。',
  unflushed: '可能少了最近幾秒的提問。',
  loadMore: '載入更多',
  loadingMore: '正在載入…',
  retry: '再試一次',
  deleted: '已刪除',
  untitled: '（沒有標題）',
  viewTurn: '在對話中查看',
  loadingTurns: '正在讀取命中的題目…',
  correct: '更正標籤',
  corrected: '人工',
  cannotCorrect: '對話已刪除，不能更正標籤。',
  save: '儲存',
  cancel: '取消',
  needBoth: '這一題還沒有標籤，標籤和答了沒都要選。',
  correctFailed: '沒有改成，請稍後再試。',
  correctGone: '找不到這一題，可能剛被刪除。',
  back: '回到檢索結果',
  readOnly: '唯讀',
  notReached: '還沒讀到這一題：',
  loadingHistory: '正在讀取對話…',
} as const;

export const turnCount = (turns: number, conversations: number): string =>
  `${String(turns)} 題，在 ${String(conversations)} 段對話裡`;
export const askedBeforeText = (at: string): string => `只算 ${at} 以前問的，跟統計同一刻。`;
export const changedSince = (expected: number): string =>
  `統計之後有更新，統計那時是 ${String(expected)} 題。`;
export const outOfScope = (turns: number): string => `另有 ${String(turns)} 題你沒有權限查看。`;
export const unreadableCount = (count: number): string =>
  `有 ${String(count)} 段對話讀不了，可能沒有算進來。`;
export const matchedCount = (count: number): string => `命中 ${String(count)} 題`;
export const buildingText = (done: number, total: number | null): string =>
  total === null
    ? '正在整理對話資料，整理完會自動查詢。'
    : `正在整理對話資料（${String(done)}／${String(total)} 段），整理完會自動查詢。`;

export const UNAVAILABLE_TEXT: Readonly<Record<ConversationSearchUnavailable['reason'], string>> = {
  'no-session-log': '這台主機沒有保存對話，查不了。',
  failed: '對話資料現在讀不到，請稍後再試；一直這樣的話，請主機管理員看伺服器日誌。',
};

export const FAILURE_TEXT: Readonly<Record<SearchFailure, string>> = {
  'signed-out': '登入已失效，請重新登入。',
  forbidden: '你不能檢索對話。',
  invalid: '條件不對，請改過再查。',
  expired: '這次查詢的結果已經過期，請重新查詢。',
  'not-found': '找不到這段對話，或你沒有權限查看。',
  audit: '稽核紀錄寫不進去，所以不顯示內容。請通知主機管理員。',
  unreadable: '這段對話的日誌讀不了，請通知主機管理員。',
  offline: '連不上伺服器，請檢查網路後再試。',
  failed: '沒有讀到，請稍後再試。',
};

export const OUTCOME_LABEL: Readonly<Record<ConversationOutcome, string>> = {
  completed: '完成',
  failed: '失敗',
  interrupted: '中斷',
  open: '還沒收尾',
};

export const STATUS_LABEL: Readonly<Record<TurnLabelStatus, string>> = {
  answered: '有答',
  partial: '部分有答',
  unanswered: '沒答',
};

export const RATING_LABEL: Readonly<Record<ConversationRating, string>> = {
  positive: '讚',
  negative: '倒讚',
};

export const OWNER_LABEL: Readonly<Record<ConversationOwner['kind'], string>> = {
  account: '帳號',
  embed: '嵌入',
  none: '未歸屬',
};

export function ownerText(owner: ConversationOwner): string {
  if (owner.kind === 'none') return OWNER_LABEL.none;
  return owner.kind === 'account' ? owner.userId : `${owner.userId}（${owner.embedder}）`;
}

export function topicName(topics: readonly TurnTopic[], id: string): string {
  if (id === OTHER_TOPIC_ID) return OTHER_TOPIC_LABEL;
  return topics.find((topic) => topic.id === id)?.label ?? id;
}
