/**
 * 唯讀打開一條對話的日誌，還在的與已刪除的都行。不拿租約、不寫檔，也不碰對話行程。
 *
 * @module
 */

import {
  interruptedTurnClosers,
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
  SessionNotFoundError,
} from '@nexus/core';
import type {
  SessionEvent,
  SessionStore,
  ReadonlyStoredSession,
  StoredSessionHeader,
} from '@nexus/core';

import { isListedThread } from '../session-list.js';

/** 日誌在，但讀不懂、少了事件，或太大讀不進來。 */
export class ConversationUnreadableError extends Error {
  override readonly name = 'ConversationUnreadableError';
}

/** 打開了、還沒讀本文的一條：先照 header 判權限，再讀。 */
export interface OpenedConversation {
  readonly header: StoredSessionHeader;
  readonly deleted: boolean;
  /**
   * 讀整份。
   *
   * @param running - 現在有一輪在跑就原樣交；不在跑，沒收尾的那一輪就在記憶體補上收尾，不永遠停在執行中。
   * @throws {@link ConversationUnreadableError}
   */
  read(running: boolean): Promise<readonly SessionEvent[]>;
}

export interface ConversationLogReaderOptions {
  readonly live: Pick<SessionStore, 'open'>;
  readonly deleted: Pick<SessionStore, 'open'>;
  readonly cwd: string;
}

/** 打開一條；不存在、是子代理的會話、或不是這個工作目錄的，回 `undefined`。 */
export type OpenConversation = (threadId: string) => Promise<OpenedConversation | undefined>;

export function createConversationLogReader({
  live,
  deleted,
  cwd,
}: ConversationLogReaderOptions): OpenConversation {
  return async (threadId) => {
    for (const [store, isDeleted] of [
      [live, false],
      [deleted, true],
    ] as const) {
      const stored = await openIn(store, threadId);
      if (stored === undefined) continue;
      if (!isListedThread(stored.header, cwd)) return undefined;
      return {
        header: stored.header,
        deleted: isDeleted,
        read: (running) => readWhole(stored, running),
      };
    }
    return undefined;
  };
}

async function openIn(
  store: Pick<SessionStore, 'open'>,
  threadId: string,
): Promise<ReadonlyStoredSession | undefined> {
  try {
    return await store.open(threadId, 'read');
  } catch (error) {
    if (error instanceof SessionNotFoundError) return undefined;
    throw classified(error);
  }
}

async function readWhole(
  stored: ReadonlyStoredSession,
  running: boolean,
): Promise<readonly SessionEvent[]> {
  let events: readonly SessionEvent[];
  try {
    events = await stored.read({ salvage: true });
  } catch (error) {
    throw classified(error);
  }
  // `salvage` 會略過中間壞掉的行；分頁拿 `seq` 當位置，少了事件就切錯。
  if (events.some((event, index) => event.seq !== index)) {
    throw new ConversationUnreadableError('日誌中間少了事件');
  }
  return running ? events : [...events, ...interruptedTurnClosers(events)];
}

function classified(error: unknown): unknown {
  return error instanceof SessionCorruptionError ||
    error instanceof SessionFormatUnsupportedError ||
    error instanceof SessionLogTooLargeError
    ? new ConversationUnreadableError(error.message, { cause: error })
    : error;
}
