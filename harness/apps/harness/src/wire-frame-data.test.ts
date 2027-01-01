import {
  InterruptPayloadSchema,
  LifecycleDataSchema,
  MessagesDataSchema,
  ToolsDataSchema,
} from '@nexus/wire/src/channel-schema.js';
import { describe, expect, it } from 'vitest';

import {
  interruptPayloadOf,
  lifecycleDataOf,
  messagesDataOf,
  toolsDataOf,
} from './wire-frame-data.js';

describe('messagesDataOf', () => {
  it('回覆開頭補上 role、丟掉宣告外的欄位；人話開頭不送', () => {
    const data = messagesDataOf({ event: 'message-start', run_id: 'r-1', id: 'm-1', index: 0 });
    expect(data).toEqual({ event: 'message-start', role: 'ai', run_id: 'r-1', id: 'm-1' });
    expect(MessagesDataSchema.parse(data)).toEqual(data);
    expect(messagesDataOf({ event: 'message-start', role: 'human', id: 'h-1' })).toBeUndefined();
  });

  it('片段只留 delta 的正文或推理；收尾的 reason、usage 不上線', () => {
    const delta = messagesDataOf({
      event: 'content-block-delta',
      run_id: 'r-1',
      index: 0,
      delta: { type: 'text-delta', text: '你好', extra: 1 },
    });
    expect(delta).toEqual({
      event: 'content-block-delta',
      run_id: 'r-1',
      delta: { type: 'text-delta', text: '你好' },
    });
    const finish = messagesDataOf({
      event: 'message-finish',
      run_id: 'r-1',
      reason: 'stop',
      usage: { input_tokens: 1 },
    });
    expect(finish).toEqual({ event: 'message-finish', run_id: 'r-1' });
    expect(MessagesDataSchema.safeParse(delta).success).toBe(true);
    expect(MessagesDataSchema.safeParse(finish).success).toBe(true);
  });

  it.each([
    ['content-block-start', { event: 'content-block-start', run_id: 'r-1', index: 0 }],
    ['usage', { event: 'usage', run_id: 'r-1' }],
    [
      'tool-call delta',
      { event: 'content-block-delta', run_id: 'r-1', delta: { type: 'tool-call-chunk' } },
    ],
    ['沒有 key', { event: 'message-finish' }],
  ])('讀方不讀或對不上的不送：%s', (_name, data) => {
    expect(messagesDataOf(data)).toBeUndefined();
  });

  it('串流錯誤沒講原因：補上讀方的那一句預設', () => {
    expect(messagesDataOf({ event: 'error', run_id: 'r-1' })).toEqual({
      event: 'error',
      run_id: 'r-1',
      message: '未指名的錯誤',
    });
  });
});

describe('toolsDataOf', () => {
  it('工具參數不是字串就照 JSON.stringify 換；output 與 tool-output-delta 不上線', () => {
    const started = toolsDataOf({
      event: 'tool-started',
      tool_call_id: 'c-1',
      tool_name: 'read_file',
      input: { path: 'a' },
    });
    expect(started).toEqual({
      event: 'tool-started',
      tool_call_id: 'c-1',
      tool_name: 'read_file',
      input: '{"path":"a"}',
    });
    expect(ToolsDataSchema.safeParse(started).success).toBe(true);
    const finished = toolsDataOf({ event: 'tool-finished', tool_call_id: 'c-1', output: { x: 1 } });
    expect(finished).toEqual({ event: 'tool-finished', tool_call_id: 'c-1' });
    expect(
      toolsDataOf({ event: 'tool-output-delta', tool_call_id: 'c-1', delta: 'x' }),
    ).toBeUndefined();
  });

  it('工具名不是字串：整顆不送', () => {
    expect(
      toolsDataOf({ event: 'tool-started', tool_call_id: 'c-1', tool_name: 1, input: '' }),
    ).toBeUndefined();
  });
});

describe('lifecycleDataOf', () => {
  it('failed 留錯誤字串與碼；認不得的事件與不是字串的 graph_name 不送', () => {
    const failed = lifecycleDataOf({
      event: 'failed',
      graph_name: 'root',
      error: 'x',
      code: 'E',
      cause: {},
    });
    expect(failed).toEqual({ event: 'failed', graph_name: 'root', error: 'x', code: 'E' });
    expect(LifecycleDataSchema.safeParse(failed).success).toBe(true);
    expect(lifecycleDataOf({ event: 'interrupted', graph_name: 'root' })).toBeUndefined();
    expect(lifecycleDataOf({ event: 'started', graph_name: 1 })).toBeUndefined();
  });
});

describe('interruptPayloadOf', () => {
  it('沒有 kind 的認不得酬載：連 kind 這一格都不帶', () => {
    expect(interruptPayloadOf({ other: 1 })).toStrictEqual({});
  });

  it('結果不明：完整的原樣通過、多的欄位剝掉；不合的只留 kind，不逐筆挑掉壞的', () => {
    const call = { log: 'root', seq: 9, callId: 'c', tool: 't', arguments: '{}' };
    const full = {
      kind: 'unknown_outcome',
      question: 'q',
      current: call,
      items: [
        { ...call, seq: 4, time: 1, agent: 'a' },
        { log: 's', seq: 0, unreadable: true },
      ],
    };
    expect(interruptPayloadOf({ ...full, extra: 1 })).toEqual(full);
    expect(interruptPayloadOf({ ...full, items: [full.items[0], { log: 'x' }] })).toEqual({
      kind: 'unknown_outcome',
    });
  });

  it('核准的動作不帶 callId；沒給參數就不帶這一格', () => {
    const payload = interruptPayloadOf({
      kind: 'approval',
      actionRequests: [{ name: 'write_file', callId: 'c-1' }],
      reviewConfigs: [{ actionName: 'write_file', allowedDecisions: ['approve', 1] }],
    });
    expect(payload).toEqual({
      kind: 'approval',
      actionRequests: [{ name: 'write_file' }],
      reviewConfigs: [{ actionName: 'write_file', allowedDecisions: ['approve'] }],
    });
    expect(InterruptPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('沒有 kind、帶 actionRequests 的照基座 interruptOn 的形狀留著', () => {
    const payload = interruptPayloadOf({ actionRequests: [{ name: 'x', args: {} }] });
    expect(payload).toEqual({ actionRequests: [{ name: 'x', args: {} }] });
    expect(InterruptPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('認不得的只留 kind，沒有 kind 的整個空著', () => {
    expect(interruptPayloadOf({ kind: 'mcp_elicitation_url', url: 'x' })).toEqual({
      kind: 'mcp_elicitation_url',
    });
    expect(interruptPayloadOf({ url: 'x' })).toEqual({});
    expect(interruptPayloadOf('x')).toEqual({});
  });
});
