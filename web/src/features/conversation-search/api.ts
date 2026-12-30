import {
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
} from '@nexus/wire';
import type {
  ConversationFilter,
  ConversationHistoryQuery,
  ConversationHistoryResponse,
  ConversationSearchRequest,
  ConversationSearchResponse,
  ConversationSearchSettings,
  ConversationSearchUnavailable,
  ConversationSearchBuilding,
  ConversationTurnsRequest,
  ConversationTurnsResponse,
  TurnLabelCorrect,
  TurnLabelCorrectionResponse,
  TurnTopicList,
} from '@nexus/wire';

export type Fetch = typeof globalThis.fetch;

export type SearchFailure =
  | 'signed-out'
  | 'forbidden'
  | 'invalid'
  | 'expired'
  | 'not-found'
  | 'audit'
  | 'unreadable'
  | 'offline'
  | 'failed';

export type Result<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly failure: SearchFailure; readonly message?: string };

const ERROR_FAILURE: Readonly<Record<string, SearchFailure>> = {
  invalid: 'invalid',
  search_expired: 'expired',
  thread_not_found: 'not-found',
  turn_not_found: 'not-found',
  audit_unavailable: 'audit',
  unreadable: 'unreadable',
};

const STATUS_FAILURE: Readonly<Record<number, SearchFailure>> = {
  401: 'signed-out',
  403: 'forbidden',
};

async function send<T>(
  fetch: Fetch,
  path: string,
  valid: (body: T) => boolean,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Result<T>> {
  let response: Response;
  try {
    response = await fetch(path.replace(/^\//u, ''), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
      credentials: 'same-origin',
    });
  } catch {
    return { kind: 'failed', failure: 'offline' };
  }
  const answer = (await response.json().catch(() => undefined)) as unknown;
  if (response.ok) {
    return typeof answer === 'object' && answer !== null && valid(answer as T)
      ? { kind: 'ok', value: answer as T }
      : { kind: 'failed', failure: 'failed' };
  }
  const { error, message } = (answer ?? {}) as { error?: unknown; message?: unknown };
  return {
    kind: 'failed',
    failure:
      (typeof error === 'string' ? ERROR_FAILURE[error] : undefined) ??
      STATUS_FAILURE[response.status] ??
      'failed',
    ...(typeof message === 'string' && { message }),
  };
}

export const readSettings = (fetch: Fetch = globalThis.fetch) =>
  send<ConversationSearchSettings>(
    fetch,
    CONVERSATION_SEARCH_PATH,
    (body) => typeof body.timeZone === 'string',
  );

export const readTopics = (fetch: Fetch = globalThis.fetch) =>
  send<TurnTopicList>(fetch, TURN_TOPICS_PATH, (body) => Array.isArray(body.topics));

const hasState = (body: { readonly state?: unknown }): boolean => typeof body.state === 'string';

export const startSearch = (
  filter: ConversationFilter,
  fetch: Fetch = globalThis.fetch,
  signal?: AbortSignal,
) =>
  send<ConversationSearchResponse>(
    fetch,
    CONVERSATION_SEARCH_PATH,
    hasState,
    { filter } satisfies ConversationSearchRequest,
    signal,
  );

export const loadMore = (
  searchId: string,
  offset: number,
  fetch: Fetch = globalThis.fetch,
  signal?: AbortSignal,
) =>
  send<ConversationSearchResponse>(
    fetch,
    CONVERSATION_SEARCH_PATH,
    hasState,
    { searchId, offset } satisfies ConversationSearchRequest,
    signal,
  );

export const readTurns = (request: ConversationTurnsRequest, fetch: Fetch = globalThis.fetch) =>
  send<ConversationTurnsResponse | ConversationSearchBuilding | ConversationSearchUnavailable>(
    fetch,
    CONVERSATION_TURNS_PATH,
    hasState,
    request,
  );

export function readHistory(
  query: ConversationHistoryQuery,
  fetch: Fetch = globalThis.fetch,
): Promise<Result<ConversationHistoryResponse>> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) search.set(key, String(value));
  return send<ConversationHistoryResponse>(
    fetch,
    `${CONVERSATION_HISTORY_PATH}?${search.toString()}`,
    (body) => Array.isArray((body.page as { events?: unknown } | undefined)?.events),
  );
}

export const correctLabel = (body: TurnLabelCorrect, fetch: Fetch = globalThis.fetch) =>
  send<TurnLabelCorrectionResponse>(
    fetch,
    TURN_LABEL_CORRECTIONS_PATH,
    (answer) => typeof answer.status === 'string',
    body,
  );
