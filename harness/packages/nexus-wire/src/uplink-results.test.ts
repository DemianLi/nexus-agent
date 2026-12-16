import type {
  FeedbackRecordResult as CoreFeedbackRecordResult,
  MessageFeedbackDeleteResult,
  MessageFeedbackListResult,
  MessageFeedbackPutResult,
} from '@nexus/core/src/feedback.ts';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  successResponse,
  type FeedbackDeleteResult,
  type FeedbackListResult,
  type FeedbackPutResult,
  type FeedbackRecordResult,
  type RpcMethod,
} from './protocol.js';
import type { UplinkErrorCode, UplinkResults } from './uplink-results.js';

describe('上行結果表', () => {
  it('表上的方法剛好是 RpcMethod，一支不多、一支不少', () => {
    expectTypeOf<keyof UplinkResults>().toEqualTypeOf<RpcMethod>();
  });

  it('feedback 的 core 結果放得進 wire 那一格（wire 是契約）', () => {
    expectTypeOf<MessageFeedbackPutResult>().toExtend<FeedbackPutResult>();
    expectTypeOf<MessageFeedbackDeleteResult>().toExtend<FeedbackDeleteResult>();
    expectTypeOf<MessageFeedbackListResult>().toExtend<FeedbackListResult>();
    expectTypeOf<CoreFeedbackRecordResult>().toExtend<FeedbackRecordResult>();
  });

  it('業務錯誤碼是封閉的 23 碼', () => {
    expectTypeOf<UplinkErrorCode>().toEqualTypeOf<
      | 'thread_not_found'
      | 'thread_archived'
      | 'thread_active'
      | 'title_invalid'
      | 'fork_unavailable'
      | 'thread_busy'
      | 'thread_deleted'
      | 'thread_not_deleted'
      | 'restore_expired'
      | 'restore_conflict'
      | 'model_unavailable'
      | 'goal_not_found'
      | 'goal_stale'
      | 'goal_not_active'
      | 'target_not_found'
      | 'version_conflict'
      | 'note_blank'
      | 'note_too_large'
      | 'deliverable_no_anchor'
      | 'deliverable_not_found'
      | 'deliverable_not_regular_file'
      | 'deliverable_too_large'
      | 'deliverable_not_text'
    >();
  });

  it('給幾支方法就只有那幾支的碼', () => {
    expectTypeOf<UplinkErrorCode<'thread.pin'>>().toEqualTypeOf<
      'thread_not_found' | 'thread_archived'
    >();
    expectTypeOf<UplinkErrorCode<'thread.unpin'>>().toBeNever();
  });
});

describe('successResponse 只收表上那一格', () => {
  it('方法名不上線，result 原樣', () => {
    expect(successResponse('run.cancel', 7, { ok: true, value: { accepted: true } })).toEqual({
      type: 'success',
      id: 7,
      result: { ok: true, value: { accepted: true } },
    });
  });

  it('表外的欄位、別支方法的結果編不過', () => {
    // @ts-expect-error -- `run.cancel` 的結果沒有 `run_id`
    successResponse('run.cancel', 1, { ok: true, value: { accepted: true, run_id: 'r' } });
    // @ts-expect-error -- 這是 `run.start` 的結果
    successResponse('run.cancel', 1, { ok: true, value: { run_id: 'r' } });
    // @ts-expect-error -- 沒有 `ok`／`value` 外殼的裸結果不是合法回應
    successResponse('run.cancel', 1, { accepted: true });
  });

  it('答好幾支方法的那一份，要每一支都收得下', () => {
    type PinOrArchive = 'thread.pin' | 'thread.archive';
    const notFound = { ok: false, error: { code: 'thread_not_found' } } as const;
    const active = { ok: false, error: { code: 'thread_active' } } as const;
    successResponse<PinOrArchive>('thread.pin', 1, notFound);
    // @ts-expect-error -- `thread_active` 只有 `thread.archive` 有，`thread.pin` 收不下
    successResponse<PinOrArchive>('thread.pin', 1, active);
  });
});
