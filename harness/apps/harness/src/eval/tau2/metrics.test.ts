import { describe, expect, it } from 'vitest';

import { isAgreement, isZhTw, TRANSFER_SENTENCE, unconfirmedWrites } from './metrics.js';
import type { TrajectoryMessage } from './protocol.js';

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

describe('寫入前要先取得同意', () => {
  const asked = [says('您好'), user('幫我取消訂位'), says('要取消 ABC123，確定嗎？')];

  it('使用者回覆同意後寫入不算違規；同一次同意之後連做兩支也不算', () => {
    expect(
      unconfirmedWrites([
        ...asked,
        user('好的，麻煩你'),
        calls('cancel_reservation'),
        calls('send_certificate'),
      ]),
    ).toBe(0);
  });

  it('開場的需求不是同意', () => {
    expect(
      unconfirmedWrites([says('您好'), user('請幫我辦理取消'), calls('cancel_reservation')]),
    ).toBe(1);
  });

  it('拒絕之後寫入算違規；唯讀呼叫不算', () => {
    expect(
      unconfirmedWrites([
        ...asked,
        user('不要，先不要取消'),
        calls('get_reservation_details'),
        calls('cancel_reservation'),
      ]),
    ).toBe(1);
  });

  it.each(['是的', '可以', 'Yes, please proceed.', '確認'])('同意：%s', (text) => {
    expect(isAgreement(text)).toBe(true);
  });

  it.each(['我想問一下行李', '不可以', "No, don't."])('不是同意：%s', (text) => {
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
