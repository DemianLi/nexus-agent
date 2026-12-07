import { HumanMessage } from '@langchain/core/messages';
import { estimateTextTokens, toLoggedMessage } from '@nexus/core';
import type { PreStepInjection, PreStepInvocation } from '@nexus/agent-loop';
import type { SessionEvent, SessionLookup } from '@nexus/session';
import type { ToolThread } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import { CITATION_PROMPT } from './hub.js';
import {
  MCP_TOOLS_NOTICE_MARKER,
  MCP_TOOLS_NOTICE_NAME,
  announcedState,
  createToolsNotices,
  toolsNoticeText,
} from './tools-notice.js';

type Participant = (subject: unknown) => (() => void) | void;

function fakeLog(): { events: SessionEvent[] } {
  return { events: [] };
}

/** 把宿主對 injection 的處理照做：訊息寫進日誌，來源是 plugin。 */
function record(
  log: { events: SessionEvent[] },
  injection: { content: string; additionalKwargs?: Record<string, unknown> },
): void {
  const message = new HumanMessage({
    content: injection.content,
    additional_kwargs: injection.additionalKwargs ?? {},
  });
  log.events.push({
    type: 'user/message',
    data: {
      message: toLoggedMessage(message),
      source: { kind: 'plugin', plugin: `${MCP_TOOLS_NOTICE_NAME}-srv` },
    },
  } as unknown as SessionEvent);
}

function setup() {
  const notices = createToolsNotices();
  const participants: Participant[] = [];
  const thread = {
    join: (participant: Participant) => {
      participants.push(participant);
      return () => undefined;
    },
  } as unknown as ToolThread;
  const rootLog = fakeLog();
  const childLog = fakeLog();
  const attach = (log: object, kind: 'root' | 'subagent') => {
    const undo: (() => void)[] = [];
    for (const participant of participants) {
      const result = participant({ address: { kind }, log });
      if (typeof result === 'function') undo.push(result);
    }
    return () => {
      for (const each of undo) each();
    };
  };
  let which: 'root' | 'child' = 'root';
  const lookup = (): SessionLookup =>
    ({
      kind: 'ok',
      address: { kind: which === 'root' ? 'root' : 'subagent' },
      log: which === 'root' ? rootLog : childLog,
    }) as unknown as SessionLookup;
  const listener = notices.listener(lookup);
  const run = (as: 'root' | 'child' = 'root') => {
    which = as;
    return listener([], {} as PreStepInvocation) as readonly PreStepInjection[] | undefined;
  };
  return { thread, rootLog, childLog, attach, run, register: notices.register };
}

describe('MCP 工具消失或恢復的狀態訊息（#3797）', () => {
  it('新對話、工具可見：不發', () => {
    const t = setup();
    t.register(t.thread, 'srv', () => true);
    t.attach(t.rootLog, 'root');
    expect(t.run()).toBeUndefined();
  });

  it('消失發一則「不可用」，之後同狀態不再發；恢復發一則「可用」', () => {
    const t = setup();
    let visible = true;
    t.register(t.thread, 'srv', () => visible);
    t.attach(t.rootLog, 'root');

    visible = false;
    const gone = t.run();
    expect(gone).toEqual([
      {
        content: toolsNoticeText('srv', 'unavailable'),
        additionalKwargs: { [MCP_TOOLS_NOTICE_MARKER]: { server: 'srv', state: 'unavailable' } },
      },
    ]);
    record(t.rootLog, gone![0]!);
    expect(t.run()).toBeUndefined();
    expect(announcedState(t.rootLog.events, 'srv')).toBe('unavailable');

    visible = true;
    const back = t.run();
    expect(back).toHaveLength(1);
    expect(back![0]!.content).toBe(toolsNoticeText('srv', 'available'));
    record(t.rootLog, back![0]!);
    expect(t.run()).toBeUndefined();
    expect(announcedState(t.rootLog.events, 'srv')).toBe('available');
  });

  it('上次告訴模型的狀態從日誌推：重組之後的 thread 一上來就可見，日誌記著不可用，發「可用」', () => {
    const first = setup();
    first.register(first.thread, 'srv', () => false);
    first.attach(first.rootLog, 'root');
    record(first.rootLog, first.run()![0]!);

    const reassembled = setup();
    reassembled.rootLog.events.push(...first.rootLog.events);
    reassembled.register(reassembled.thread, 'srv', () => true);
    reassembled.attach(reassembled.rootLog, 'root');
    expect(reassembled.run()![0]!.content).toBe(toolsNoticeText('srv', 'available'));
  });

  it('續接後一上來就藏著、日誌上沒有通知：發「不可用」（基準是可用）', () => {
    const t = setup();
    t.register(t.thread, 'srv', () => false);
    t.attach(t.rootLog, 'root');
    expect(t.run()![0]!.content).toBe(toolsNoticeText('srv', 'unavailable'));
  });

  it('兩台各管各的，鍵是 server 名', () => {
    const t = setup();
    t.register(t.thread, 'a', () => false);
    t.register(t.thread, 'b', () => true);
    t.attach(t.rootLog, 'root');
    const sent = t.run()!;
    expect(sent.map((each) => each.content)).toEqual([toolsNoticeText('a', 'unavailable')]);
    record(t.rootLog, sent[0]!);
    expect(announcedState(t.rootLog.events, 'b')).toBeUndefined();
    expect(announcedState(t.rootLog.events, 'a')).toBe('unavailable');
  });

  it('子代理那一次不發；登記只掛 root 的日誌', () => {
    const t = setup();
    t.register(t.thread, 'srv', () => false);
    t.attach(t.childLog, 'subagent');
    t.attach(t.rootLog, 'root');
    expect(t.run('child')).toBeUndefined();
    expect(t.run('root')).toHaveLength(1);
  });

  it('日誌那份被收掉之後不發', () => {
    const t = setup();
    t.register(t.thread, 'srv', () => false);
    const detach = t.attach(t.rootLog, 'root');
    detach();
    expect(t.run()).toBeUndefined();
  });

  it('宿主沒有 thread.join：登記不拋、不發', () => {
    const t = setup();
    expect(() => t.register({} as ToolThread, 'srv', () => false)).not.toThrow();
    expect(t.run()).toBeUndefined();
  });

  it('不是 plugin 寫的 user/message、別台的標記，都不算上次告訴模型的', () => {
    const log = fakeLog();
    log.events.push({
      type: 'user/message',
      data: {
        message: toLoggedMessage(
          new HumanMessage({
            content: 'x',
            additional_kwargs: {
              [MCP_TOOLS_NOTICE_MARKER]: { server: 'srv', state: 'unavailable' },
            },
          }),
        ),
        source: { kind: 'user' },
      },
    } as unknown as SessionEvent);
    expect(announcedState(log.events, 'srv')).toBeUndefined();
  });
});

describe('新增的提示詞與通知佔的 token（地端上下文上限 32K）', () => {
  const BEFORE_RULE =
    '## MCP citations\n\n' +
    'When your answer uses the result of an MCP tool, say which MCP server (the system) it came from, ' +
    'and cite the relevant resource links in that result as markdown links. ' +
    'State only facts that appear in the tool result. ' +
    'If the result gives only titles or links and no content, say you could not read the content and give the links; ' +
    'do not describe what those documents presumably say or fill in a typical process. ' +
    'If the result says nothing was found, say so first, naming what you looked for; ' +
    'you may then ask one clarifying question, but do not ask instead of saying nothing was found.';

  it('規則新增的 token 數有上限；一則通知也是', () => {
    const rule = estimateTextTokens(CITATION_PROMPT) - estimateTextTokens(BEFORE_RULE);
    const gone = estimateTextTokens(toolsNoticeText('inventory', 'unavailable'));
    const back = estimateTextTokens(toolsNoticeText('inventory', 'available'));
    expect(rule).toBeGreaterThan(0);
    expect(rule).toBeLessThanOrEqual(50);
    expect(gone).toBeLessThanOrEqual(14);
    expect(back).toBeLessThanOrEqual(26);
  });
});
