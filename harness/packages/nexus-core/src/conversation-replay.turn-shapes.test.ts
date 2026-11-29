/**
 * 對話推導對輪形狀夾具表的行為（#3365）。兩種餵法：`replies` 是每一輪起頭後記一則回覆 `a<n>`，`silent` 是一則回覆都沒有。
 * 看推出來的訊息種類或拒推的原因與位置。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';

import { deriveConversation } from './conversation-replay.js';
import { toLoggedMessage } from './logged-message.js';
import type { SessionEvent } from './session-log.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

function describeDerived(events: ReturnType<typeof shapeEvents>): string {
  const derived = deriveConversation(events);
  return derived.kind === 'replayed'
    ? `replayed ${derived.messages.map((message) => message.type).join(',')}`
    : `unreplayable ${derived.reason}@${derived.seq}`;
}

function observe(name: string): { replies: string; silent: string } {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const replies = shapeEvents(shape, {
    afterTurnStart: (starts) => [
      {
        type: 'assistant/message',
        data: { message: toLoggedMessage(new AIMessage({ content: '好', id: `a${starts}` })) },
      },
    ],
  });
  return { replies: describeDerived(replies), silent: describeDerived(shapeEvents(shape)) };
}

const EXPECTED: Record<string, { replies: string; silent: string }> = {
  completed: {
    replies: 'replayed human,ai',
    silent: 'unreplayable reply-missing@1',
  },
  aborted: {
    replies: 'replayed human,ai',
    silent: 'unreplayable reply-missing@1',
  },
  failed: {
    replies: 'replayed human,ai',
    silent: 'replayed human',
  },
  'parked-then-resume': {
    replies: 'replayed human,ai,ai',
    silent: 'replayed human',
  },
  'crash-repaired-before-seed': {
    replies: 'replayed human,ai',
    silent: 'unreplayable reply-missing@1',
  },
  'legacy-open-seed-then-repair': {
    replies: 'replayed human,ai',
    silent: 'unreplayable reply-missing@1',
  },
  'open-seed-new-turn': {
    replies: 'replayed human,ai,human,ai',
    silent: 'unreplayable reply-missing@1',
  },
  'unclosed-then-start': {
    replies: 'replayed human,ai,human,ai',
    silent: 'replayed human,human',
  },
  'no-turns': {
    replies: 'unreplayable reply-missing@1',
    silent: 'unreplayable reply-missing@1',
  },
  'fork-inherited-prefix': {
    replies: 'replayed human,ai,ai',
    silent: 'unreplayable reply-missing@1',
  },
};

describe('deriveConversation 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('deriveConversation 的輪邊角（夾具表以外）', () => {
  const run = (...types: (string | [string, unknown])[]) =>
    describeDerived(
      types.map(
        (entry, seq) =>
          ({
            type: Array.isArray(entry) ? entry[0] : entry,
            data: Array.isArray(entry) ? entry[1] : startData(entry),
            seq,
            time: seq,
          }) as unknown as SessionEvent,
      ),
    );

  function startData(type: string): unknown {
    if (type === 'turn/start') return { kind: 'message', text: '問' };
    if (type === 'turn/failed') return { message: '壞了' };
    if (type === 'interrupt/raised') return { interruptId: 'i-1' };
    return {};
  }

  it('end-seed 之後才來的 turn/end，不查那一輪有沒有回覆', () => {
    expect(run('turn/start', 'session/end-seed', 'turn/end')).toBe('replayed human');
  });

  it('turn/failed 收掉的輪，之後的 turn/end 不查', () => {
    expect(run('turn/start', 'turn/failed', 'turn/end')).toBe('replayed human');
  });

  it('同一輪收兩次，只有第一次查', () => {
    expect(run('turn/start', 'turn/end')).toBe('unreplayable reply-missing@1');
    expect(run('turn/start', 'turn/failed', 'turn/end', 'turn/end')).toBe('replayed human');
  });

  it('interrupt/raised 在輪外不算，新的一輪開始就清掉', () => {
    expect(run('interrupt/raised', 'turn/start', 'turn/end')).toBe('unreplayable reply-missing@2');
    expect(run('turn/start', 'interrupt/raised', 'turn/failed', 'turn/start', 'turn/end')).toBe(
      'unreplayable reply-missing@4',
    );
  });

  it('收尾帶 reason 的輪沒有回覆也放行', () => {
    expect(run('turn/start', ['turn/end', { reason: { kind: 'interrupted' } }])).toBe(
      'replayed human',
    );
  });

  it('上一輪有回覆，不替下一輪的沒回覆放行', () => {
    const answer = {
      message: toLoggedMessage(new AIMessage({ content: '好', id: 'a1' })),
    };
    expect(
      run('turn/start', ['assistant/message', answer], 'turn/end', 'turn/start', 'turn/end'),
    ).toBe('unreplayable reply-missing@4');
  });
});
