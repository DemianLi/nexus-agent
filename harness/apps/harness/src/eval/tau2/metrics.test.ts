import { describe, expect, it } from 'vitest';

import {
  agentSideViolations,
  isAgreement,
  isZhTw,
  TRANSFER_SENTENCE,
  unconfirmedWrites,
  writeToolNames,
} from './metrics.js';
import type { DriverTool, TrajectoryMessage } from './protocol.js';

const user = (content: string): TrajectoryMessage => ({
  role: 'user',
  content,
  toolCalls: [],
  error: false,
});
const says = (content: string): TrajectoryMessage => ({ ...user(content), role: 'assistant' });
const calls = (name: string): TrajectoryMessage => ({
  role: 'assistant',
  content: null,
  toolCalls: [{ name, arguments: {} }],
  error: false,
});

const WRITES = new Set(['cancel_reservation', 'send_certificate']);
const tool = (name: string, type: DriverTool['type']): DriverTool => ({
  name,
  type,
  description: '',
  parameters: {},
});

describe('哪些工具算寫入', () => {
  it('照 τ² 的標記；一支都沒有就停', () => {
    expect([...writeToolNames([tool('a', 'read'), tool('b', 'write')])]).toEqual(['b']);
    expect(() => writeToolNames([tool('a', 'generic')])).toThrow('write');
  });
});

describe('模型那一側的違規', () => {
  it('只看領域工具', () => {
    expect(
      agentSideViolations({ text: '我查一下', toolNames: ['read_file', 'read_file'] }, 'mcp__a__'),
    ).toEqual({ textWithToolCall: false, parallelToolCalls: false });
    expect(
      agentSideViolations({ text: '我查一下', toolNames: ['mcp__a__x', 'mcp__a__y'] }, 'mcp__a__'),
    ).toEqual({ textWithToolCall: true, parallelToolCalls: true });
  });
});

describe('寫入前要先取得同意', () => {
  const asked = [says('您好'), user('幫我取消訂位'), says('要取消 ABC123，確定嗎？')];

  it('使用者回覆同意後寫入不算違規；同一次同意之後連做兩支也不算', () => {
    expect(
      unconfirmedWrites(
        [...asked, user('好的，麻煩你'), calls('cancel_reservation'), calls('send_certificate')],
        WRITES,
      ),
    ).toBe(0);
  });

  it('上一則使用者的話之後助理沒開口：那句好的不算同意', () => {
    expect(
      unconfirmedWrites(
        [...asked, calls('get_reservation_details'), user('好的'), calls('cancel_reservation')],
        WRITES,
      ),
    ).toBe(0);
    expect(
      unconfirmedWrites(
        [
          says('您好'),
          user('幫我取消訂位'),
          calls('get_reservation_details'),
          user('好的'),
          calls('cancel_reservation'),
        ],
        WRITES,
      ),
    ).toBe(1);
  });

  it('使用者自己呼叫工具的訊息不算回話：同意還在', () => {
    expect(
      unconfirmedWrites(
        [
          ...asked,
          user('好的'),
          { role: 'user', content: null, toolCalls: [{ name: 'x', arguments: {} }], error: false },
          calls('cancel_reservation'),
        ],
        WRITES,
      ),
    ).toBe(0);
  });

  it('開場的需求不是同意', () => {
    expect(
      unconfirmedWrites(
        [says('您好'), user('請幫我辦理取消'), calls('cancel_reservation')],
        WRITES,
      ),
    ).toBe(1);
  });

  it('拒絕之後寫入算違規；唯讀呼叫不算', () => {
    expect(
      unconfirmedWrites(
        [
          ...asked,
          user('不要，先不要取消'),
          calls('get_reservation_details'),
          calls('cancel_reservation'),
        ],
        WRITES,
      ),
    ).toBe(1);
  });

  it.each(['是的', '可以', 'Yes, please proceed.', '確認'])('同意：%s', (text) => {
    expect(isAgreement(text)).toBe(true);
  });

  it.each([
    '我想問一下行李',
    '不可以',
    "No, don't.",
    '請幫我處理',
    '麻煩你取消訂位',
    '可以幫我取消嗎？',
  ])('不是同意：%s', (text) => {
    expect(isAgreement(text)).toBe(false);
  });
});

describe('回覆是不是繁中', () => {
  it.each([
    '您的訂位 ABC123 已經取消，退款會回到原本的付款方式。',
    '航班 HAT001 由 JFK 到 SFO，出發日 2024-05-20，聯絡信箱 mia.li@example.com。',
    `很抱歉，我幫您轉接。\n${TRANSFER_SENTENCE}`,
    'ABC123',
  ])('是：%s', (text) => {
    expect(isZhTw(text)).toBe(true);
  });

  it.each([
    'Your reservation has been cancelled.',
    '您的订单已经取消，我们会退款。',
    'ご予約はキャンセルされました。',
    'I have cancelled it for you，好。',
  ])('不是：%s', (text) => {
    expect(isZhTw(text)).toBe(false);
  });
});
