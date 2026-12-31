import { LABEL_BACKFILL_PATH, LABEL_BACKFILL_PREVIEW_PATH, TURN_TOPICS_PATH } from '@nexus/wire';
import type {
  LabelBackfillCommand,
  LabelBackfillPreviewResponse,
  LabelBackfillStatus,
  TurnTopicAction,
  TurnTopicList,
} from '@nexus/wire';

import { send, type DateRange, type Fetch } from '@/features/conversation-search';

export const applyTopicAction = (action: TurnTopicAction, fetch: Fetch = globalThis.fetch) =>
  send<TurnTopicList>(fetch, TURN_TOPICS_PATH, (body) => Array.isArray(body.topics), action);

const isStatus = (body: LabelBackfillStatus): boolean => typeof body.enabled === 'boolean';

export const readBackfill = (fetch: Fetch = globalThis.fetch) =>
  send<LabelBackfillStatus>(fetch, LABEL_BACKFILL_PATH, isStatus);

export const commandBackfill = (command: LabelBackfillCommand, fetch: Fetch = globalThis.fetch) =>
  send<LabelBackfillStatus>(fetch, LABEL_BACKFILL_PATH, isStatus, command);

export function previewBackfill(
  range: DateRange,
  askedBefore: number,
  fetch: Fetch = globalThis.fetch,
) {
  const search = new URLSearchParams({ ...range, askedBefore: String(askedBefore) });
  return send<LabelBackfillPreviewResponse>(
    fetch,
    `${LABEL_BACKFILL_PREVIEW_PATH}?${search.toString()}`,
    (body) => typeof body.state === 'string',
  );
}
