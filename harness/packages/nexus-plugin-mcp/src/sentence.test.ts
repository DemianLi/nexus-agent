import type { ToolThread } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import { countSentences } from './sentence.js';

type Listener = (event: { type: string; data: object }) => void;

/** 假的 thread：`join` 收下的參與者由測試接上會話。 */
function thread() {
  const participants: ((subject: unknown) => void)[] = [];
  const attach = (kind: string): Listener => {
    let listener: Listener = () => undefined;
    for (const participant of participants) {
      participant({
        address: { kind },
        observe: (added: Listener) => {
          listener = added;
        },
      });
    }
    return (event) => {
      listener(event);
    };
  };
  return {
    thread: {
      join: (participant: (subject: unknown) => void) => participants.push(participant),
    } as unknown as ToolThread,
    attach,
  };
}

const turn = (kind: string) => ({ type: 'turn/start', data: { kind } });
const message = (kind: string) => ({ type: 'user/message', data: { source: { kind } } });

describe('countSentences', () => {
  it('人送出的與插的話各算一句；接續、目標續跑、背景子代理、外掛塞的都不算', () => {
    const { thread: made, attach } = thread();
    const sentence = countSentences(made);
    const root = attach('root');
    expect(sentence()).toBe(0);
    root(turn('message'));
    expect(sentence()).toBe(1);
    for (const event of [
      turn('resume'),
      turn('goal'),
      turn('subagent-settled'),
      turn('agent-message'),
      message('plugin'),
      message('subagent-settled'),
      message('session-reference'),
      { type: 'tool/call', data: {} },
    ]) {
      root(event);
      expect(sentence()).toBe(1);
    }
    root(message('user'));
    expect(sentence()).toBe(2);
    root(turn('message'));
    expect(sentence()).toBe(3);
  });

  it('子代理的日誌不算：委派指示的來源也寫成 user', () => {
    const { thread: made, attach } = thread();
    const sentence = countSentences(made);
    const root = attach('root');
    root(turn('message'));
    root(turn('message'));
    attach('subagent')(message('user'));
    expect(sentence()).toBe(2);
  });

  it('沒有接上會話、或宿主沒有 join：不知道是第幾句', () => {
    expect(countSentences(thread().thread)()).toBeUndefined();
    expect(countSentences({} as ToolThread)()).toBeUndefined();
  });
});
