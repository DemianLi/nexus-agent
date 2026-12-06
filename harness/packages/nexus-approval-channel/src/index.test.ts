import * as core from '@nexus/core';
import { describe, expect, it } from 'vitest';

import {
  APPROVAL_CHANNEL_CONTRACT_VERSION,
  APPROVAL_INTERRUPT_KIND,
  approvalChannelToken,
  CHANNEL_FOR_THREAD_SERVICE,
  CHANNEL_SERVICE,
  QUESTION_INTERRUPT_KIND,
} from './index.js';

describe('@nexus/approval-channel 的定義', () => {
  it('token 名是 approvalChannel，契約版本是 semver 常數', () => {
    expect(approvalChannelToken).toEqual({
      name: 'approvalChannel',
      version: APPROVAL_CHANNEL_CONTRACT_VERSION,
    });
    expect(APPROVAL_CHANNEL_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('轉出的名字與 core 是同一個值（單向轉出，不是複製）', () => {
    expect(CHANNEL_FOR_THREAD_SERVICE).toBe(core.CHANNEL_FOR_THREAD_SERVICE);
    expect(CHANNEL_SERVICE).toBe(core.CHANNEL_SERVICE);
    expect(QUESTION_INTERRUPT_KIND).toBe(core.QUESTION_INTERRUPT_KIND);
    expect(APPROVAL_INTERRUPT_KIND).toBe(core.APPROVAL_INTERRUPT_KIND);
  });
});
