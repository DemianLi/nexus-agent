/**
 * 每輪的主題與「答了沒」標籤：主題清單的讀寫與人工更正的路徑、本文與回應（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）。
 * server 在前台回答（`harness` 的 `turn-labels/turn-label-routes.ts`），web 只透過這裡拿。
 *
 * - **路徑在 `/admin/` 底下、不在 `/threads/` 底下**：主題清單在 harness home、稽核檔與帳號簿只在前台；per-thread 下 `/threads/` 會轉給對話行程，
 *   而且 `/threads/` 的閘門只讓 thread 的擁有者進。更正要跨擁有者（管理員改別人的輪），所以不是 `/threads/:id/commands/*` 的 RPC。
 * - **本文用嚴格的 zod 宣告解析**：多一格、少一格、型別不對都整顆不收（同 `rpc-param-schema.ts` 的做法）。
 *
 * @module
 */

import { z } from 'zod';

/**
 * 主題清單：讀（`GET`，要帶 `content-type: application/json`）、整份換掉（`PUT`，本文 {@link TurnTopicsPut}）、
 * 做一個動作（`POST`，本文 {@link TurnTopicAction}，套在 server 當下的清單上）。
 */
export const TURN_TOPICS_PATH = '/admin/turn-topics';

/** 更正一輪的標籤（`POST`，本文 {@link TurnLabelCorrect}）。 */
export const TURN_LABEL_CORRECTIONS_PATH = '/admin/turn-label-corrections';

/** 答題狀態：答了、部分答了、答不了。 */
export const TURN_LABEL_STATUSES = ['answered', 'partial', 'unanswered'] as const;

export type TurnLabelStatus = (typeof TURN_LABEL_STATUSES)[number];

/** 模型挑不到清單裡的主題時歸到這裡。保留字，清單裡不能有這個 id。 */
export const OTHER_TOPIC_ID = 'other';

/** 畫面上 {@link OTHER_TOPIC_ID} 與沒有標籤的題目叫什麼。管理員取的名稱不能跟它們一樣。 */
export const OTHER_TOPIC_LABEL = '其他';
export const UNLABELED_LABEL = '未標記';

/** 主題 id：小寫英數開頭，只含小寫英數與 `-`，最長 64 字。 */
export const TOPIC_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** 使用中的主題最多幾個。 */
export const MAX_TURN_TOPICS = 100;

/** 一份清單連停用與併掉的最多幾個主題。 */
export const MAX_LISTED_TOPICS = 1000;

/** 使用中的 `{ id, label }` 序列化後最多幾個 UTF-8 位元組：分類請求整份帶著走。 */
export const MAX_ACTIVE_TOPICS_BYTES = 8192;

/** 一題最多貼幾個主題。 */
export const MAX_LABELS_PER_TURN = 5;

/** 主題名稱最多幾個字元（UTF-16 code unit）。 */
export const MAX_TOPIC_LABEL_LENGTH = 100;

const TopicIdSchema = z
  .string()
  .regex(TOPIC_ID_PATTERN)
  .refine((id) => id !== OTHER_TOPIC_ID, { message: `"${OTHER_TOPIC_ID}" 是保留字` });

const TopicLabelSchema = z.string().trim().min(1).max(MAX_TOPIC_LABEL_LENGTH);

export const TurnTopicSchema = z
  .strictObject({
    id: TopicIdSchema,
    label: TopicLabelSchema,
    /** 停用：不再給模型選，舊的題目照樣算它。使用中的沒有這一格。 */
    disabled: z.literal(true).optional(),
    /** 併入哪一個使用中的主題：舊的題目算到那一個。沒併就沒有這一格。 */
    mergedInto: TopicIdSchema.optional(),
  })
  .readonly();

/** 使用中：沒停用、也沒併入別的。 */
export function isActiveTopic(topic: z.infer<typeof TurnTopicSchema>): boolean {
  return topic.disabled !== true && topic.mergedInto === undefined;
}

/**
 * 一題存的主題 id 照目前的清單換成現在算哪幾個：併掉的換成併入的那一個，換完重複的只留一個。其餘原樣。
 */
export function resolveTopicIds(
  topics: readonly z.infer<typeof TurnTopicSchema>[],
  ids: readonly string[],
): readonly string[] {
  const merged = new Map(topics.map((topic) => [topic.id, topic.mergedInto]));
  return [...new Set(ids.map((id) => merged.get(id) ?? id))];
}

const TopicsSchema = z
  .array(TurnTopicSchema)
  .min(1)
  .max(MAX_LISTED_TOPICS)
  .refine((topics) => new Set(topics.map((topic) => topic.id)).size === topics.length, {
    message: '主題 id 重複',
  })
  .readonly();

/** 版本：從 1 起，每改一次加一。 */
const VersionSchema = z.number().int().positive();

/**
 * 一份主題清單：`GET` 的回應、`PUT` 成功的回應，也是 harness home 裡那個檔的內容。
 * `addedVersion` 是最後一次新增主題、或恢復停用的主題時的版本；從沒有過就沒有這一格。解除合併不算。
 */
export const TurnTopicListSchema = z
  .strictObject({
    version: VersionSchema,
    addedVersion: VersionSchema.optional(),
    topics: TopicsSchema,
  })
  .readonly();

/**
 * 送進來的清單另外要守的：使用中的 1 到 {@link MAX_TURN_TOPICS} 個、整份不超過 {@link MAX_ACTIVE_TOPICS_BYTES}，併入的目標是使用中的。
 * 目標一定是使用中的，所以併入不會成鏈、也不會繞成圈。讀檔不查這幾條。
 */
const PutTopicsSchema = TopicsSchema.unwrap().superRefine((topics, context) => {
  const active = topics.filter(isActiveTopic);
  const reject = (message: string): void => context.addIssue({ code: 'custom', message });
  if (active.length === 0) reject('至少要有一個使用中的主題');
  if (active.length > MAX_TURN_TOPICS) reject(`使用中的標籤超過 ${String(MAX_TURN_TOPICS)} 個`);
  const sent = JSON.stringify(active.map(({ id, label }) => ({ id, label })));
  if (new TextEncoder().encode(sent).length > MAX_ACTIVE_TOPICS_BYTES) {
    reject(`使用中的清單太長（超過 ${String(MAX_ACTIVE_TOPICS_BYTES)} 位元組）`);
  }
  const activeIds = new Set(active.map((topic) => topic.id));
  for (const topic of topics) {
    if (topic.mergedInto !== undefined && !activeIds.has(topic.mergedInto)) {
      reject(
        `"${topic.id}" 併入的 "${topic.mergedInto}" 不是使用中的主題（要停用或併掉它，先解除併到它的合併）`,
      );
    }
  }
});

/** 看起來一樣的名稱算同名：全形半形、大小寫、頭尾空白與看不見的字元（例如 `U+200B`）不分。整個看不見的是空字串。 */
export function topicLabelKey(label: string): string {
  return label
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .trim()
    .toLowerCase();
}

/**
 * 管理網頁的一個動作。`topic`、`into` 是送出的人看到的那一格：跟 server 上現在的不同（別人剛改過）就不做、回 `version_conflict`。
 * 新增的 `id` 由 server 產生。
 */
export const TurnTopicActionSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('add'), label: TopicLabelSchema }),
    z.strictObject({
      action: z.literal('rename'),
      topic: TurnTopicSchema,
      label: TopicLabelSchema,
    }),
    z.strictObject({ action: z.enum(['disable', 'restore', 'unmerge']), topic: TurnTopicSchema }),
    z.strictObject({ action: z.literal('merge'), topic: TurnTopicSchema, into: TurnTopicSchema }),
  ])
  .readonly();

/** `PUT` 的本文：`ifVersion` 是改的人讀到的版本，對不上回 409（兩個管理員同時改，後到的不蓋掉先到的）。 */
export const TurnTopicsPutSchema = z
  .strictObject({ ifVersion: VersionSchema, topics: PutTopicsSchema })
  .readonly();

/**
 * 更正的本文：哪條 thread 的哪一輪（`turnSeq` 是那一輪 `turn/start {kind:'message'}` 的 `seq`），改成哪幾個主題或答題狀態。
 * 兩格至少給一格；沒給的那一格沿用那一輪現在的標籤（有人工更正取最後一筆，否則取模型的），那一輪還沒有標籤就兩格都要給。
 */
export const TurnLabelCorrectSchema = z
  .strictObject({
    threadId: z.string().min(1),
    turnSeq: z.number().int().nonnegative(),
    /** 1 到 {@link MAX_LABELS_PER_TURN} 個，不重複；`other` 只能單獨給。 */
    topics: z
      .array(z.union([TopicIdSchema, z.literal(OTHER_TOPIC_ID)]))
      .min(1)
      .max(MAX_LABELS_PER_TURN)
      .refine((ids) => new Set(ids).size === ids.length, { message: '主題重複' })
      .refine((ids) => ids.length === 1 || !ids.includes(OTHER_TOPIC_ID), {
        message: `"${OTHER_TOPIC_ID}" 不能跟別的主題一起給`,
      })
      .optional(),
    status: z.enum(TURN_LABEL_STATUSES).optional(),
  })
  .refine((body) => body.topics !== undefined || body.status !== undefined, {
    message: 'topics 與 status 至少給一格',
  })
  .readonly();

export type TurnTopic = z.infer<typeof TurnTopicSchema>;
export type TurnTopicList = z.infer<typeof TurnTopicListSchema>;
export type TurnTopicsPut = z.infer<typeof TurnTopicsPutSchema>;
export type TurnTopicAction = z.infer<typeof TurnTopicActionSchema>;
export type TurnLabelCorrect = z.infer<typeof TurnLabelCorrectSchema>;

/** 更正成功的回應：寫進日誌的那一筆（`turn/label-correction`）的內容。 */
export interface TurnLabelCorrectionResponse {
  readonly turnSeq: number;
  /** 第一個主題。 */
  readonly topic: string;
  /** 兩個以上時的完整一串（含第一個）。 */
  readonly topics?: readonly string[];
  readonly status: TurnLabelStatus;
  readonly topicsVersion: number;
}

/**
 * 失敗的回應本文（`error` 是穩定的碼）：
 *
 * - `invalid`（400）：本文不合宣告；`message` 說哪裡。
 * - `version_conflict`（409）：`PUT` 的 `ifVersion` 不是現在的版本，或 `POST` 要改的那個主題剛被別人改過；`current` 是現在的清單。
 * - `label_taken`（409）：名稱跟現有的一樣（含停用與併掉的）、是保留的名稱，或沒有看得見的字；`message` 說是哪一個。
 * - `thread_not_found`（404）：沒有這條 thread，或你讀不到它（兩種不分，免得拿更正去探別人的 thread 在不在）。
 * - `turn_not_found`（404）：那一個 `seq` 不是這條 thread 上 root 的一句人話。
 * - `label_missing`（409）：那一輪還沒有標籤，只給了一格。
 * - `unavailable`（503）：稽核紀錄寫不進去、讀不到那條 thread 的擁有者，或交不到那條 thread 的寫入方（per-thread 時對話行程的回答讀不懂也算，那時可能已經寫進去了）；可以重試。
 */
export type TurnLabelRouteError =
  | { readonly error: 'invalid'; readonly message: string }
  | { readonly error: 'version_conflict'; readonly current: TurnTopicList }
  | { readonly error: 'label_taken'; readonly message: string; readonly current: TurnTopicList }
  | { readonly error: 'thread_not_found' }
  | { readonly error: 'turn_not_found' }
  | { readonly error: 'label_missing' }
  | { readonly error: 'unavailable'; readonly message: string };
