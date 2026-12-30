/** 打開日誌時各種讀不了怎麼分。真的檔上的行為在 `conversation-search-routes.test.ts`。 */

import {
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
  SessionNotFoundError,
} from '@nexus/core';
import { expect, it } from 'vitest';

import { CWD } from '../turn-stats/turn-stats.fixture.js';
import {
  ConversationUnreadableError,
  createConversationLogReader,
} from './conversation-log-reader.js';

const missing = {
  open: async (id: string) => Promise.reject(new SessionNotFoundError(id, '沒有')),
};
const openWith = (error: Error) =>
  createConversationLogReader({
    live: { open: async () => Promise.reject(error) },
    deleted: missing,
    cwd: CWD,
  })('t');

it.each([
  ['壞掉', new SessionCorruptionError('t', '第一行不是 JSON')],
  ['版本比較新', new SessionFormatUnsupportedError('t', 99)],
  ['太大', new SessionLogTooLargeError('t', 'too-large', 2, 1, 0)],
])('日誌%s：說讀不了，原因留著', async (_, error) => {
  const thrown = await openWith(error).catch((each: unknown) => each);
  expect(thrown).toBeInstanceOf(ConversationUnreadableError);
  expect(thrown).toMatchObject({ message: error.message, cause: error });
});

it('別種錯原樣拋；兩邊都沒有是找不到', async () => {
  const error = new Error('沒有權限讀檔');
  await expect(openWith(error)).rejects.toBe(error);
  expect(await openWith(new SessionNotFoundError('t', '沒有'))).toBeUndefined();
});
