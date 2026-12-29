import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';

import type { WireAttachmentRef } from './attachments.js';
import type { CompactionPayload } from './compaction.js';
import type {
  ModelUsagePayload,
  WireContextBreakdown,
  WireContextMeasure,
  WireContextMessageParts,
  WireSummaryThreshold,
} from './context-pressure.js';
import type { TurnStopCause } from './conversation.js';
import type { CustomFramePayloads } from './custom-frame.js';
import {
  CUSTOM_FRAME_ENTITY_SCHEMAS,
  CUSTOM_FRAME_PAYLOAD_SCHEMAS,
  CustomEventSchema,
  LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS,
} from './custom-frame-schema.js';
import type { DeliverablesPresentedPayload, WirePresentedFile } from './deliverables.js';
import type { GoalActivationPayload, GoalPayload, WireGoal } from './goal.js';
import type { ImageOffloadItem, ImageOffloadPayload } from './image-offload.js';
import type {
  AgentMessagePayload,
  InboxPayload,
  SettleNoticePayload,
  WireClaimedInput,
  WireClaimedTurnInput,
  WireClaimedSource,
  WireQueuedInput,
  WireQueuedInputSource,
  WireSessionReference,
} from './inbox.js';
import type { LlmRetryPayload, LlmRetryStartedPayload } from './llm-retry.js';
import type { MessageDiscardPayload } from './message-discard.js';
import type { PlanModePayload } from './plan-mode.js';
import type { ProjectionPayload } from './projection.js';
import type { SubagentCatalogPayload } from './subagent-catalog.js';
import type { SubagentMention } from './subagent-list.js';
import type { SubagentStatusPayload } from './subagent-status.js';
import type { TitlePayload } from './title.js';
import type { TodosPayload, WireTodoItem } from './todos.js';
import type { WorkspaceChangesPayload } from './workspace-changes.js';

interface Vector {
  readonly name: string;
  readonly frame: unknown;
}

interface Vectors {
  readonly description: string;
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../custom-frame-vectors.json', import.meta.url), 'utf8'),
);

const NAMES = Object.keys(CUSTOM_FRAME_PAYLOAD_SCHEMAS);

function nameOf(vector: Vector): unknown {
  return (vector.frame as { params?: { data?: { name?: unknown } } }).params?.data?.name;
}

function uncovered(valid: readonly Vector[]): string[] {
  const seen = new Set(valid.map(nameOf));
  return NAMES.filter((name) => !seen.has(name));
}

describe('custom-frame-vectors.json', () => {
  it('有說明，每一筆都有名字、名字不重複', () => {
    expect(vectors.description.length).toBeGreaterThan(0);
    const names = [...vectors.valid, ...vectors.invalid].map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(vectors.valid.map((vector) => [vector.name, vector.frame] as const))(
    'valid「%s」照嚴格宣告整顆收',
    (_name, frame) => {
      const parsed = CustomEventSchema.safeParse(frame);
      expect(parsed.error?.issues).toBeUndefined();
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector.frame] as const))(
    'invalid「%s」整顆不收',
    (_name, frame) => {
      expect(CustomEventSchema.safeParse(frame).success).toBe(false);
    },
  );

  it('表上每個名字都至少有一筆 valid', () => {
    expect(NAMES).toHaveLength(20);
    expect(uncovered(vectors.valid)).toEqual([]);
  });

  it('紅例：拿掉某個名字唯一的那幾筆樣本，覆蓋檢查就點名它', () => {
    const withoutTitle = vectors.valid.filter((vector) => nameOf(vector) !== 'title');
    expect(uncovered(withoutTitle)).toEqual(['title']);
  });

  it('紅例：任何一筆 valid 多帶一個宣告外的欄位就不收（信封、params、data、payload 各層）', () => {
    for (const vector of vectors.valid) {
      const frame = structuredClone(vector.frame) as {
        params: { data: { name: string; payload: Record<string, unknown> } };
      };
      const { params } = frame;
      const { data } = params;
      expect(CustomEventSchema.safeParse({ ...frame, extra: 1 }).success, vector.name).toBe(false);
      expect(
        CustomEventSchema.safeParse({ ...frame, params: { ...params, extra: 1 } }).success,
        vector.name,
      ).toBe(false);
      expect(
        CustomEventSchema.safeParse({
          ...frame,
          params: { ...params, data: { ...data, extra: 1 } },
        }).success,
        vector.name,
      ).toBe(false);
      expect(
        CustomEventSchema.safeParse({
          ...frame,
          params: { ...params, data: { ...data, payload: { ...data.payload, extra: 1 } } },
        }).success,
        vector.name,
      ).toBe(false);
    }
  });

  it('寬鬆那份剝掉多的欄位、照收；形狀不對的照樣不收', () => {
    const loose = LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS;
    expect(loose.title.parse({ title: '月報', extra: 1 })).toEqual({ title: '月報' });
    expect(loose.title.safeParse({}).success).toBe(false);
    expect(CUSTOM_FRAME_PAYLOAD_SCHEMAS.title.safeParse({ title: '月報', extra: 1 }).success).toBe(
      false,
    );
  });
});

describe('schema 跟各領域檔的 interface 逐欄相等', () => {
  type Payload<K extends keyof typeof CUSTOM_FRAME_PAYLOAD_SCHEMAS> = z.infer<
    (typeof CUSTOM_FRAME_PAYLOAD_SCHEMAS)[K]
  >;
  type Entity<K extends keyof typeof CUSTOM_FRAME_ENTITY_SCHEMAS> = z.infer<
    (typeof CUSTOM_FRAME_ENTITY_SCHEMAS)[K]
  >;

  it('每一格酬載', () => {
    expectTypeOf<Payload<'compaction'>>().toEqualTypeOf<CompactionPayload>();
    expectTypeOf<Payload<'model/usage'>>().toEqualTypeOf<ModelUsagePayload>();
    expectTypeOf<Payload<'context/measure'>>().toEqualTypeOf<WireContextMeasure>();
    expectTypeOf<Payload<'deliverables/presented'>>().toEqualTypeOf<DeliverablesPresentedPayload>();
    expectTypeOf<Payload<'goal'>>().toEqualTypeOf<GoalPayload>();
    expectTypeOf<Payload<'goal/activation'>>().toEqualTypeOf<GoalActivationPayload>();
    expectTypeOf<Payload<'image-offload'>>().toEqualTypeOf<ImageOffloadPayload>();
    expectTypeOf<Payload<'inbox'>>().toEqualTypeOf<InboxPayload>();
    expectTypeOf<Payload<'subagent/settle-notice'>>().toEqualTypeOf<SettleNoticePayload>();
    expectTypeOf<Payload<'subagent/agent-message'>>().toEqualTypeOf<AgentMessagePayload>();
    expectTypeOf<Payload<'llm-retry'>>().toEqualTypeOf<LlmRetryPayload>();
    expectTypeOf<Payload<'llm-retry-started'>>().toEqualTypeOf<LlmRetryStartedPayload>();
    expectTypeOf<Payload<'message-discard'>>().toEqualTypeOf<MessageDiscardPayload>();
    expectTypeOf<Payload<'plan'>>().toEqualTypeOf<PlanModePayload>();
    expectTypeOf<Payload<'projection'>>().toEqualTypeOf<ProjectionPayload>();
    expectTypeOf<Payload<'subagent/catalog'>>().toEqualTypeOf<SubagentCatalogPayload>();
    expectTypeOf<Payload<'subagent/status'>>().toEqualTypeOf<SubagentStatusPayload>();
    expectTypeOf<Payload<'title'>>().toEqualTypeOf<TitlePayload>();
    expectTypeOf<Payload<'todos'>>().toEqualTypeOf<TodosPayload>();
    expectTypeOf<Payload<'workspace/changes'>>().toEqualTypeOf<WorkspaceChangesPayload>();
    expectTypeOf<CustomFramePayloads['inbox']>().toEqualTypeOf<InboxPayload>();
  });

  it('酬載引用的實體', () => {
    expectTypeOf<Entity<'TurnStopCauseSchema'>>().toEqualTypeOf<TurnStopCause>();
    expectTypeOf<Entity<'WireAttachmentRefSchema'>>().toEqualTypeOf<WireAttachmentRef>();
    expectTypeOf<Entity<'SubagentMentionSchema'>>().toEqualTypeOf<SubagentMention>();
    expectTypeOf<Entity<'WireSessionReferenceSchema'>>().toEqualTypeOf<WireSessionReference>();
    expectTypeOf<Entity<'WireQueuedInputSourceSchema'>>().toEqualTypeOf<WireQueuedInputSource>();
    expectTypeOf<Entity<'WireClaimedSourceSchema'>>().toEqualTypeOf<WireClaimedSource>();
    expectTypeOf<Entity<'WireQueuedInputSchema'>>().toEqualTypeOf<WireQueuedInput>();
    expectTypeOf<Entity<'WireClaimedInputSchema'>>().toEqualTypeOf<WireClaimedInput>();
    expectTypeOf<Entity<'WireClaimedTurnInputSchema'>>().toEqualTypeOf<WireClaimedTurnInput>();
    expectTypeOf<Entity<'WireSummaryThresholdSchema'>>().toEqualTypeOf<WireSummaryThreshold>();
    expectTypeOf<
      Entity<'WireContextMessagePartsSchema'>
    >().toEqualTypeOf<WireContextMessageParts>();
    expectTypeOf<Entity<'WireContextBreakdownSchema'>>().toEqualTypeOf<WireContextBreakdown>();
    expectTypeOf<Entity<'WirePresentedFileSchema'>>().toEqualTypeOf<WirePresentedFile>();
    expectTypeOf<Entity<'WireGoalSchema'>>().toEqualTypeOf<WireGoal>();
    expectTypeOf<Entity<'ImageOffloadItemSchema'>>().toEqualTypeOf<ImageOffloadItem>();
    expectTypeOf<Entity<'WireTodoItemSchema'>>().toEqualTypeOf<WireTodoItem>();
  });
});
