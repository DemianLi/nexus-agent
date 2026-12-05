import { describe, expect, it } from 'vitest';

import { firstDecisionType } from './approval-reply.js';

describe('firstDecisionType', () => {
  it.each([
    ['沒有回答', undefined],
    ['null', null],
    ['沒有 decisions', { action: 'accept' }],
    ['decisions 是空的', { decisions: [] }],
  ])('%s：undefined', (_name, response) => {
    expect(firstDecisionType(response)).toBeUndefined();
  });

  it('只看第一個決定', () => {
    expect(firstDecisionType({ decisions: [{ type: 'reject' }, { type: 'approve' }] })).toBe(
      'reject',
    );
  });
});
