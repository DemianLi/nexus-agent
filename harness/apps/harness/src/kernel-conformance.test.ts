import { defineHooks } from '@nexus/sdk';
import type { Manifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import { recordHooks } from './kernel-conformance-hooks.js';
import { ownRowApplyFailed, ownRowReached } from './kernel-conformance.js';

const HOST_ONLY = [
  'nexus-composition: 內核：host:memory Pending → Loading',
  'nexus-composition: 內核：host:memory Loading → Active',
  'nexus-composition: 內核：ApplyFailed { fiber: FiberId { index: 1, generation: 0 }, name: "host:memory", error: "x" }',
  'nexus-composition: 內核：host:memory Unloading → Failed',
].join('\n');

const OWN_ACTIVE = 'nexus-composition: 內核：memory Loading → Active';
const OWN_FAILED = 'nexus-composition: 內核：memory Unloading → Failed';
const OWN_APPLY_FAILED =
  'nexus-composition: 內核：ApplyFailed { fiber: FiberId { index: 2, generation: 0 }, name: "memory", error: "x" }';

describe('一致性套件只認本列的內核狀態行', () => {
  it('只有宿主列 host:memory 的行時，memory 這一列不算 Active、Failed、ApplyFailed', () => {
    expect(ownRowReached(HOST_ONLY, 'memory', 'Active')).toBe(false);
    expect(ownRowReached(HOST_ONLY, 'memory', 'Failed')).toBe(false);
    expect(ownRowReached(HOST_ONLY, 'memory', 'Active', 'Failed')).toBe(false);
    expect(ownRowApplyFailed(HOST_ONLY, 'memory')).toBe(false);
  });

  it('有本列的行時算', () => {
    expect(ownRowReached(`${HOST_ONLY}\n${OWN_ACTIVE}`, 'memory', 'Active')).toBe(true);
    expect(ownRowReached(`${HOST_ONLY}\n${OWN_FAILED}`, 'memory', 'Failed')).toBe(true);
    expect(ownRowReached(OWN_FAILED, 'memory', 'Active', 'Failed')).toBe(true);
    expect(ownRowReached(OWN_FAILED, 'memory', 'Active')).toBe(false);
    expect(ownRowApplyFailed(`${HOST_ONLY}\n${OWN_APPLY_FAILED}`, 'memory')).toBe(true);
  });

  it('別列的 ApplyFailed 錯誤訊息裡提到本列名字，不算本列的', () => {
    const other =
      'nexus-composition: 內核：ApplyFailed { fiber: FiberId { index: 3, generation: 0 }, name: "other", error: "name: \\"memory\\", " }';
    expect(ownRowApplyFailed(other, 'memory')).toBe(false);
  });
});

describe('hooks-schema 量得到函式閘門', () => {
  const manifest = { hooks: defineHooks('tools:gate', 'thread:gate') } as unknown as Manifest;
  const args = [{ name: 'probe', args: {}, callId: undefined }, () => ({ kind: 'allow' })];
  const fixtures = { samples: { 'tools:gate': [args], 'thread:gate': [args] } };

  async function problemsOf(decision: unknown): Promise<string[]> {
    const recorder = recordHooks({
      tools: () => ({ gate: () => undefined, threadSource: () => undefined }) as never,
    });
    const tools = recorder.handles['tools']!({} as never) as unknown as {
      gate(listener: () => unknown): void;
      threadSource(source: (thread: { gate(listener: () => unknown): void }) => void): void;
    };
    tools.gate(() => decision);
    tools.threadSource((thread) => thread.gate(() => decision));
    return recorder.verify(manifest, fixtures);
  }

  it('合 schema 的決定沒有問題', async () => {
    expect(await problemsOf({ kind: 'ask', reason: '先給人看' })).toEqual([]);
  });

  it('不合的決定兩個接法都指名', async () => {
    const problems = await problemsOf({ kind: 'deny' });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('tools:gate 交出的值不合輸出 schema');
    expect(problems[1]).toContain('thread:gate 交出的值不合輸出 schema');
  });
});
