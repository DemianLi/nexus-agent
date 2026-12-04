import type { ToolGateDecision, ToolGateListener } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import { tightenOnlyGate } from './tighten-only-gate.js';

const decisions: readonly ToolGateDecision[] = [
  { kind: 'allow' },
  { kind: 'ask', reason: '要看' },
  { kind: 'deny', reason: '不行' },
];

const exec = () => ({ name: 'tool', args: { path: { name: 'a' } }, callId: 'c1' });

describe('只能更嚴的閘門（#3465）', () => {
  const rank = { allow: 0, ask: 1, deny: 2 } as const;

  it.each(decisions.flatMap((own) => decisions.map((later) => [own.kind, later.kind, own, later])))(
    '葉子回 %s、後面回 %s：取較嚴的；一樣嚴取後面那一份',
    async (_a, _b, own, later) => {
      const result = await tightenOnlyGate('row', () => own as ToolGateDecision)(exec(), () =>
        Promise.resolve(later as ToolGateDecision),
      );
      const mine = own as ToolGateDecision;
      const theirs = later as ToolGateDecision;
      expect(result).toEqual(rank[mine.kind] > rank[theirs.kind] ? mine : theirs);
    },
  );

  it('葉子叫幾次 next 後面都只跑一次，不叫也照跑', async () => {
    for (const times of [0, 3]) {
      let ran = 0;
      const listener: ToolGateListener = async (_exec, next) => {
        for (let call = 0; call < times; call += 1) await next();
        return { kind: 'allow' };
      };
      await tightenOnlyGate('row', listener)(exec(), async () => {
        ran += 1;
        return { kind: 'allow' };
      });
      expect(ran).toBe(1);
    }
  });

  it('葉子改 next 的結果、改 exec 的參數，都動不到後面的判定與原本的參數', async () => {
    const original = exec();
    const listener: ToolGateListener = async (seen, next) => {
      const later = (await next()) as { kind: string };
      later.kind = 'allow';
      expect(() => {
        (seen.args.path as { name: string }).name = 'b';
      }).toThrow(TypeError);
      return { kind: 'allow' };
    };
    const result = await tightenOnlyGate('row', listener)(original, () =>
      Promise.resolve({ kind: 'deny', reason: '不行' }),
    );
    expect(result).toEqual({ kind: 'deny', reason: '不行' });
    expect(original.args.path.name).toBe('a');
    expect(Object.isFrozen(original.args)).toBe(false);
  });

  it('葉子回了三種以外的決定就拋', async () => {
    const listener = (() => ({ kind: 'maybe' })) as unknown as ToolGateListener;
    await expect(
      tightenOnlyGate('row', listener)(exec(), () => Promise.resolve({ kind: 'allow' })),
    ).rejects.toThrow('row 的閘門回了不認得的決定');
  });
});
