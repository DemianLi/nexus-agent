import type {
  ConversationFilter,
  ConversationOutcome,
  ConversationOwner,
  ConversationRating,
  TurnLabelStatus,
} from '@nexus/wire';

/** 日期條件；省略的那一頭不限。 */
export interface DateRange {
  readonly from?: string;
  readonly to?: string;
}

/** 表單上日期以外的條件。 */
export interface Conditions {
  readonly user: string;
  readonly keyword: string;
  /** 主題 id，或 {@link UNLABELED}。 */
  readonly topics: readonly string[];
  readonly outcomes: readonly ConversationOutcome[];
  readonly statuses: readonly TurnLabelStatus[];
  readonly ratings: readonly ConversationRating[];
  readonly owners: readonly ConversationOwner['kind'][];
}

/** 「未標記」跟主題放在同一個清單：主題 id 不會是空字串。 */
export const UNLABELED = '';

export const NO_CONDITIONS: Conditions = {
  user: '',
  keyword: '',
  topics: [],
  outcomes: [],
  statuses: [],
  ratings: [],
  owners: [],
};

/** 從統計的某個題數點過來：那個數字算的是哪些題目。 */
export interface Jump {
  readonly conditions: Partial<Conditions>;
  readonly dates: DateRange;
  /** 統計查的那一刻；之後才問的不算。 */
  readonly askedBefore: number;
  /** 統計寫的題數。 */
  readonly expected: number;
}

export function toggled<T>(list: readonly T[], value: T): readonly T[] {
  return list.includes(value) ? list.filter((each) => each !== value) : [...list, value];
}

/** 沒標籤的題目不會有主題，兩邊都選一定查不到，所以選了一邊就放掉另一邊。 */
export function toggledTopic(list: readonly string[], value: string): readonly string[] {
  const kept =
    value === UNLABELED
      ? list.filter((each) => each === UNLABELED)
      : list.filter((each) => each !== UNLABELED);
  return toggled(kept, value);
}

/** 指名了使用者，擁有者就是那一個帳號，種類不看。 */
export function filterOf(conditions: Conditions, dates: DateRange): ConversationFilter {
  const user = conditions.user.trim();
  const keyword = conditions.keyword.trim();
  const { topics, outcomes, statuses, ratings, owners } = conditions;
  return {
    ...dates,
    ...(user !== ''
      ? { owners: [{ kind: 'account' as const, userId: user }] }
      : owners.length > 0 && { owners: owners.map((kind) => ({ kind })) }),
    ...(topics.includes(UNLABELED) ? { labeled: false } : topics.length > 0 && { topics }),
    ...(outcomes.length > 0 && { outcomes }),
    ...(statuses.length > 0 && { statuses }),
    ...(ratings.length > 0 && { ratings }),
    ...(keyword !== '' && { keyword }),
  };
}
