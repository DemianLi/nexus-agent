import { MODEL_DOES_NOT_SUPPORT_IMAGES } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import {
  attachmentRejectionText,
  messageTooLargeText,
  sendRejectionText,
} from '@/shared/connection/send-rejection';

import {
  HUMAN_MESSAGE_LIMIT_CHARS,
  humanMessageRejection,
} from '../../../../harness/packages/nexus-core/src/human-message-admission';

describe('attachmentRejectionText', () => {
  it('模型不收圖與伺服器不收附件換成給人看的話；不認得的碼回 undefined', () => {
    expect(attachmentRejectionText(MODEL_DOES_NOT_SUPPORT_IMAGES)).toContain('目前的模型不收圖片');
    expect(attachmentRejectionText('not_supported')).toBe('這個伺服器不收附件。');
    expect(attachmentRejectionText('invalid_argument')).toBeUndefined();
    expect(attachmentRejectionText(undefined)).toBeUndefined();
  });
});

describe('sendRejectionText', () => {
  it('沒點名時照附件的話（模型不收圖、不收附件、別的碼用伺服器自己的訊息）', () => {
    expect(sendRejectionText(MODEL_DOES_NOT_SUPPORT_IMAGES, true, false)).toContain('不收圖片');
    expect(sendRejectionText('not_supported', true, false)).toBe('這個伺服器不收附件。');
    expect(sendRejectionText('invalid_argument', false, false)).toBeUndefined();
  });

  it('只點名子代理被拒 not_supported：說的是子代理，不誤說不收附件', () => {
    expect(sendRejectionText('not_supported', false, true)).toBe(
      '這個伺服器不收點名子代理：取消標記再送。',
    );
  });

  it('附件與點名都帶時分不出是哪個不收：用伺服器自己的訊息', () => {
    expect(sendRejectionText('not_supported', true, true)).toBeUndefined();
  });

  it('點名時別的碼照舊：名字不在清單上用伺服器的訊息，模型不收圖仍說圖', () => {
    expect(sendRejectionText('invalid_argument', false, true)).toBeUndefined();
    expect(sendRejectionText(MODEL_DOES_NOT_SUPPORT_IMAGES, true, true)).toContain('不收圖片');
  });
});

describe('messageTooLargeText', () => {
  it('字數與上限取自伺服器的訊息', () => {
    expect(messageTooLargeText('message-too-large: 這則訊息有 7,001 字，超過上限 7,000 字')).toBe(
      '這則訊息有 7,001 字，超過上限 7,000 字。請刪短，或拆成幾則再送。',
    );
  });

  it('伺服器實際回的那一句認得出來（代碼與句型跟伺服器同步）', () => {
    const chars = HUMAN_MESSAGE_LIMIT_CHARS + 1;
    const told = messageTooLargeText(humanMessageRejection('x'.repeat(chars)) ?? '');
    expect(told).toContain(`有 ${chars.toLocaleString('en-US')} 字`);
    expect(told).toContain('請刪短');
    expect(told).not.toContain('message-too-large');
  });

  it('形狀對不上：只拿掉代碼，其餘照原句', () => {
    expect(messageTooLargeText('message-too-large: 太長了')).toBe('太長了');
    expect(
      messageTooLargeText('message-too-large: 這則訊息有 2 字，超過上限 1 字（另有說明）'),
    ).toBe('這則訊息有 2 字，超過上限 1 字（另有說明）');
  });

  it('拿掉代碼後什麼都不剩：給一句通用的', () => {
    expect(messageTooLargeText('message-too-large:')).toBe('訊息太長，請刪短或拆開再送。');
  });

  it('不是這個代碼開頭的回 undefined', () => {
    expect(messageTooLargeText('訊息要有非空白的文字')).toBeUndefined();
    expect(messageTooLargeText('提到 message-too-large: 的別的話')).toBeUndefined();
  });
});
