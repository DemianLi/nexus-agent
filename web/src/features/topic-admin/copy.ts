import type { LabelBackfillJob, LabelBackfillPreview } from '@nexus/wire';

export const TOPIC_COPY = {
  manage: '管理標籤',
  loading: '正在讀取…',
  retry: '再試一次',
  list: '標籤清單',
  add: '新增標籤',
  addSubmit: '新增',
  name: '標籤名稱',
  missing: '請輸入標籤名稱。',
  rename: '改名',
  save: '儲存',
  cancel: '取消',
  disable: '停用',
  restore: '恢復',
  merge: '合併',
  unmerge: '解除合併',
  disabled: '已停用',
  noTarget: '沒有別的使用中的標籤可以併。',
  changed: '清單剛被改過，下面是現在的內容。',
  conflict: '這個標籤剛被別人改過，這次沒有改。下面是現在的內容。',
  addedFromOther: '。回到統計可以把貼成「其他」的重貼一次。',
} as const;

export const mergedInto = (label: string): string => `併入「${label}」`;
export const mergeInto = (label: string): string => `「${label}」要併到哪一個？`;
export const added = (label: string): string => `已新增「${label}」`;

export const BACKFILL_COPY = {
  heading: '補貼標籤',
  loading: '正在算要送幾題…',
  disabled: '標籤功能已關閉，不能補貼。要用請主機管理員打開。',
  nothing: '這段期間沒有要補的題目。',
  starting: '正在開始…',
  stop: '停止補貼',
  stopping: '正在停止…',
  waiting: '剩下的對話暫時打不開，過一會自動再試。',
  paused: '標籤功能已關閉，暫時不會前進。',
  auditPending: '稽核紀錄還沒寫進去，會自動補記。請通知主機管理員。',
  changed: '要送的題數變多了，還沒有開始。看過新的題數再按一次。',
  busy: '已經有一份補貼在做。',
  gone: '這一份已經結束了。',
  refused: '稽核紀錄寫不進去，沒有開始。請通知主機管理員。',
  notReady: '對話資料還在整理，請稍後再試。',
  host: '主機上的命令列',
} as const;

export const startLabel = (turns: number): string => `補貼 ${String(turns)} 題`;

const count = (turns: number, text: string): string | undefined =>
  turns > 0 ? `${text}${text.endsWith('」') ? '' : ' '}${String(turns)} 題` : undefined;

const joined = (parts: readonly (string | undefined)[]): string =>
  parts.filter((part) => part !== undefined).join('、');

/** 要送幾次、各是什麼。 */
export function sendText({ unlabeled, relabel }: LabelBackfillPreview): string {
  const parts = [count(unlabeled, '未標記'), count(relabel, '重貼「其他」')];
  return `會送 ${String(unlabeled + relabel)} 次：${joined(parts)}。`;
}

/** 這段期間還有幾題補不了，為什麼。都沒有就是空字串。 */
export function cannotText({ deleted, open, unreadable }: LabelBackfillPreview): string {
  const parts = [
    count(deleted, '對話已刪除'),
    count(open, '還沒收尾'),
    count(unreadable, '日誌讀不了'),
  ];
  const text = joined(parts);
  return text === '' ? '' : `另外補不了的：${text}。`;
}

/** 哪幾天；`from` 是 `undefined` 就是不限開頭。 */
export const daysText = (from: string | undefined, to: string): string =>
  from === undefined ? `到 ${to}` : from === to ? to : `${from}–${to}`;

export const doneTurns = ({ counts }: LabelBackfillJob): number =>
  counts.labeled + counts.skipped + counts.failed + counts.deleted;

export function progressText(job: LabelBackfillJob): string {
  const done = `${String(doneTurns(job))}／${String(job.total)} 題`;
  if (job.state === 'running') return `補貼中：做到 ${done}`;
  return job.state === 'stopped' ? `已停止：做了 ${done}` : `上次補貼完成：${done}`;
}

export function outcomeText({ counts }: LabelBackfillJob): string {
  return joined([
    count(counts.labeled, '貼上'),
    count(counts.skipped, '不用再貼'),
    count(counts.failed, '失敗'),
    count(counts.deleted, '對話已刪除'),
  ]);
}
