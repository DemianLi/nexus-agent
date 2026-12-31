/**
 * 管理網頁對主題清單做的一個動作（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）：只動那一個主題，套在當下的清單上，
 * 所以兩個管理員同時改不同的主題不會互相蓋掉。純函式，讀寫檔在 `topic-list.ts`。
 *
 * 訊息直接給管理員看：說「標籤」，用名稱稱呼，不寫 `id`。
 *
 * @module
 */

import {
  isActiveTopic,
  OTHER_TOPIC_ID,
  OTHER_TOPIC_LABEL,
  topicLabelKey,
  UNLABELED_LABEL,
} from '@nexus/wire';
import type { TurnTopic, TurnTopicAction, TurnTopicList } from '@nexus/wire';

export type TopicChange =
  | { readonly ok: true; readonly topics: readonly TurnTopic[] }
  | { readonly ok: false; readonly error: 'version_conflict' }
  | { readonly ok: false; readonly error: 'label_taken' | 'invalid'; readonly message: string };

const RESERVED: ReadonlySet<string> = new Set(
  [OTHER_TOPIC_LABEL, UNLABELED_LABEL, OTHER_TOPIC_ID].map(topicLabelKey),
);

/** 名稱比對用的索引：{@link topicLabelKey} 對叫這個名稱的主題。 */
function labelIndex(topics: readonly TurnTopic[]): ReadonlyMap<string, readonly TurnTopic[]> {
  const index = new Map<string, TurnTopic[]>();
  for (const topic of topics) {
    const key = topicLabelKey(topic.label);
    const same = index.get(key);
    if (same === undefined) index.set(key, [topic]);
    else same.push(topic);
  }
  return index;
}

/**
 * 名稱能不能用。
 *
 * @param own - 正在改名的那一個的 `id`；自己跟自己不算同名。
 * @returns 不能用的理由。
 */
function labelTaken(
  index: ReadonlyMap<string, readonly TurnTopic[]>,
  label: string,
  own?: string,
): string | undefined {
  const key = topicLabelKey(label);
  if (key === '') return '名稱要有看得見的字。';
  if (RESERVED.has(key)) return `「${label}」是保留的名稱，請換一個。`;
  const same = index.get(key)?.find((topic) => topic.id !== own);
  if (same === undefined) return undefined;
  const where =
    same.mergedInto !== undefined ? '，已經合併' : same.disabled === true ? '，已經停用' : '';
  return `已經有「${same.label}」${where}。`;
}

/** 整份換掉時，新加的與改了名的不能跟別的同名。原本就同名、這次沒動的照收。 */
export function changedLabelTaken(
  before: readonly TurnTopic[],
  after: readonly TurnTopic[],
): string | undefined {
  const labels = new Map(before.map((topic) => [topic.id, topic.label]));
  const index = labelIndex(after);
  for (const topic of after) {
    if (labels.get(topic.id) === topic.label) continue;
    const taken = labelTaken(index, topic.label, topic.id);
    if (taken !== undefined) return taken;
  }
  return undefined;
}

/** `t1`、`t2`……清單不刪主題，所以用過的號不會再出現。短是因為使用中的 `id` 也算進清單的位元組上限。 */
function nextId(topics: readonly TurnTopic[]): string {
  const used = new Set(topics.map((topic) => topic.id));
  let next = topics.length + 1;
  while (used.has(`t${String(next)}`)) next += 1;
  return `t${String(next)}`;
}

/** 送出的人看到的那一格跟現在的一樣。 */
function unchanged(topics: readonly TurnTopic[], seen: TurnTopic): boolean {
  const now = topics.find((topic) => topic.id === seen.id);
  return (
    now !== undefined &&
    now.label === seen.label &&
    now.disabled === seen.disabled &&
    now.mergedInto === seen.mergedInto
  );
}

const refused = (message: string): TopicChange => ({ ok: false, error: 'invalid', message });
const taken = (message: string): TopicChange => ({ ok: false, error: 'label_taken', message });

/** 把 `action` 套在 `current` 上。整份清單的上限由呼叫端照宣告再查一次。 */
export function applyTopicAction(current: TurnTopicList, action: TurnTopicAction): TopicChange {
  const { topics } = current;
  if (action.action === 'add') {
    const clash = labelTaken(labelIndex(topics), action.label);
    if (clash !== undefined) return taken(clash);
    return { ok: true, topics: [...topics, { id: nextId(topics), label: action.label }] };
  }
  const { topic } = action;
  if (!unchanged(topics, topic)) return { ok: false, error: 'version_conflict' };
  const replace = (next: TurnTopic): TopicChange => ({
    ok: true,
    topics: topics.map((each) => (each.id === topic.id ? next : each)),
  });
  const { id, label, disabled, mergedInto } = topic;
  const hasMerged = topics.some((each) => each.mergedInto === id);
  switch (action.action) {
    case 'rename': {
      const clash = labelTaken(labelIndex(topics), action.label, id);
      if (clash !== undefined) return taken(clash);
      return replace({ ...topic, label: action.label });
    }
    case 'disable':
      if (!isActiveTopic(topic)) return refused(`「${label}」已經不在使用中。`);
      if (hasMerged) return refused(`有別的標籤併進「${label}」，先解除合併才能停用。`);
      if (topics.filter(isActiveTopic).length === 1) return refused('至少要留一個使用中的標籤。');
      return replace({ id, label, disabled: true });
    case 'restore':
      if (disabled !== true) return refused(`「${label}」沒有停用。`);
      return replace({ id, label, ...(mergedInto !== undefined && { mergedInto }) });
    case 'merge':
      if (!isActiveTopic(topic)) return refused(`「${label}」已經不在使用中。`);
      if (hasMerged) return refused(`有別的標籤併進「${label}」，先解除合併才能併到別的。`);
      if (action.into.id === id) return refused('不能併到自己。');
      if (!unchanged(topics, action.into)) return { ok: false, error: 'version_conflict' };
      if (!isActiveTopic(action.into)) return refused(`「${action.into.label}」不在使用中。`);
      return replace({ id, label, mergedInto: action.into.id });
    case 'unmerge':
      if (mergedInto === undefined) return refused(`「${label}」沒有合併。`);
      return replace({ id, label, ...(disabled === true && { disabled }) });
  }
}
