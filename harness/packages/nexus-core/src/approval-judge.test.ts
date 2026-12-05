import { describe, expect, it, vi } from 'vitest';

import { approvalGateToolStep } from './approval.js';
import type { ApprovalJudgeFactory } from './approval.js';
import { createBackgroundApprovalGate } from './fold.js';
import { createRegistry } from './registry.js';

const call = { name: 'rm', args: {}, callId: 'c', configurable: {} } as never;

describe('換掉「判」這一步的接縫', () => {
  it('照換上的判斷收：拒絕就不往內交', async () => {
    const next = vi.fn();
    const step = approvalGateToolStep([], { kind: 'human' }, undefined, undefined, async () => ({
      kind: 'deny',
      reason: '別處說不',
    }));
    expect(JSON.stringify(await step(call, next))).toContain('別處說不');
    expect(next).not.toHaveBeenCalled();
  });

  it('判斷拋錯就拋出去，不往內交', async () => {
    const next = vi.fn();
    const step = approvalGateToolStep([], { kind: 'human' }, undefined, undefined, async () => {
      throw new Error('判不出來');
    });
    await expect(step(call, next)).rejects.toThrow('判不出來');
    expect(next).not.toHaveBeenCalled();
  });

  it('背景閘門也向同一個工廠拿判斷器', () => {
    const factory = vi.fn<ApprovalJudgeFactory>(() => async () => ({ kind: 'run' }));
    createBackgroundApprovalGate(createRegistry(), factory);
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
