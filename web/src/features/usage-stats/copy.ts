import { UNLABELED_LABEL } from '@nexus/wire';

import type { Grain } from '@/features/usage-stats/trend';

export const STATS_COPY = {
  heading: '統計',
  loading: '正在讀取…',
  retry: '再試一次',
  refresh: '重新整理',
  labelingOff: '標籤功能已關閉。已經有標籤的照算。',
  unflushed: '可能少了最近幾秒的提問。',
  noneReadable: '讀得到的對話裡，這段期間沒有人提問。',
  noData: '還沒有資料可以算',
  turns: '提問次數',
  turnsLegend: '提問次數（左軸）',
  usersLegend: '使用人數（右軸）',
  view: '看這幾題',
  done: '順利完成',
  closed: '已經收尾',
  judged: '判斷得出答了沒',
  unlabeled: UNLABELED_LABEL,
  users: '使用人數',
  completed: '順利完成比例',
  unanswered: '無法回答率',
  partial: '部分回答',
  trend: '趨勢',
  grain: '多久一格',
  turnsAxis: '次數',
  usersAxis: '人數',
  tooLong: '這段期間太長，畫不出來。請縮短日期，或改看每週、每月。',
  noTrend: '這段期間沒有可以畫的日子。',
  pick: '指到就看得到數字；按一下或用左右鍵選到，就能看那幾題。',
  topics: '常見問題',
  topic: '標籤',
  count: '次數',
  share: '占比',
  unansweredCount: '無法回答',
  disabled: '已停用',
  overlap: '一題可以有多個標籤，各列加起來會超過總題數。',
  more: '其他數字',
  failed: '失敗',
  interrupted: '中斷',
  positive: '讚',
  negative: '倒讚',
  unattributed: '未歸屬',
  median: '一題通常等多久',
} as const;

export const GRAIN_LABEL: Readonly<Record<Grain, string>> = {
  day: '每天',
  week: '每週',
  month: '每月',
};

export const buildingText = (done: number, total: number | null): string =>
  total === null ? '整理中。' : `整理中（${String(done)}／${String(total)} 段）。`;

export const asOfText = (at: string): string => `統計到 ${at}`;

/** 一個題數的鈕：名稱說得出點過去看到什麼。 */
export const openLabel = (what: string, turns: number): string =>
  `${what} ${String(turns)} 題，到對話檢索查看`;
