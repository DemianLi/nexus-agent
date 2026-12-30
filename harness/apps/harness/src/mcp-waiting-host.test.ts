/** 「還沒連上」投影的折疊、過濾與版本號。組裝接線與上線在 `mcp-late-tools.test.ts`。 */

import { createProjectionFold, SessionRegistry, sourceKwargs, toLoggedMessage } from '@nexus/core';
import type { ProjectionUnit } from '@nexus/core';
import { HumanMessage } from '@langchain/core/messages';
import { MCP_SERVER_STATE_SOURCE, serverStateMessage, type McpAnnouncedState } from '@nexus/tools';
import { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { mcpWaitingUnit } from './mcp-waiting-host.js';

function log() {
  const sessions = new SessionRegistry('waiting');
  const say = (server: string, state: McpAnnouncedState, plugin = MCP_SERVER_STATE_SOURCE) => {
    const { content, additionalKwargs } = serverStateMessage({ server, state });
    const source = { kind: 'plugin', plugin } as const;
    const message = new HumanMessage({
      content,
      additional_kwargs: { ...additionalKwargs, ...sourceKwargs(source) },
    });
    sessions.root.append('user/message', { message: toLoggedMessage(message), source });
  };
  return { sessions, say };
}

function viewOf(sessions: SessionRegistry, configured: readonly string[]) {
  const unit = mcpWaitingUnit(new Set(configured)) as ProjectionUnit;
  const [value] = createProjectionFold([unit]).fold(sessions.root.events);
  return (value!.view as { servers: string[] }).servers;
}

describe('還沒連上的折疊', () => {
  it('空日誌是空的', () => {
    expect(viewOf(log().sessions, ['crm'])).toEqual([]);
  });

  it.each(['unavailable', 'available', 'removed'] as const)('%s 把那一台拿掉', (state) => {
    const { sessions, say } = log();
    say('crm', 'not-connected');
    say('assets', 'not-connected');
    say('crm', state);
    expect(viewOf(sessions, ['crm', 'assets'])).toEqual(['assets']);
  });

  it('沒列過的台數其他三種不加；重複講不重複列', () => {
    const { sessions, say } = log();
    say('a', 'unavailable');
    say('b', 'available');
    say('c', 'removed');
    say('crm', 'not-connected');
    say('crm', 'not-connected');
    expect(viewOf(sessions, ['a', 'b', 'c', 'crm'])).toEqual(['crm']);
  });

  it('不相干的事件回同一個參照', () => {
    const { sessions, say } = log();
    const unit = mcpWaitingUnit(new Set());
    say('crm', 'available');
    sessions.root.append('turn/start', { kind: 'message', text: '一' });
    const state = unit.init();
    for (const event of sessions.root.events) expect(unit.apply(state, event)).toBe(state);
    say('crm', 'not-connected');
    const listed = unit.apply(state, sessions.root.events.at(-1)!);
    expect(unit.apply(listed, sessions.root.events.at(-1)!)).toBe(listed);
  });

  it('來源不是狀態訊息的不算（使用者或別的插件放的）', () => {
    const { sessions, say } = log();
    say('crm', 'not-connected', 'somebody-else');
    expect(viewOf(sessions, ['crm'])).toEqual([]);
  });

  it('設定裡沒有的不列，有的照列', () => {
    const { sessions, say } = log();
    say('gone', 'not-connected');
    say('crm', 'not-connected');
    expect(viewOf(sessions, ['crm'])).toEqual(['crm']);
  });

  it('__proto__ 是合法的服務名', () => {
    const { sessions, say } = log();
    say('__proto__', 'not-connected');
    expect(viewOf(sessions, ['__proto__'])).toEqual(['__proto__']);
    say('__proto__', 'available');
    expect(viewOf(sessions, ['__proto__'])).toEqual([]);
  });

  it('wire 另寫的 key 與版本號等於單元的', () => {
    const unit = mcpWaitingUnit(new Set());
    expect(unit.key).toBe(MCP_WAITING_PROJECTION);
    expect(unit.stateVersion).toBe(MCP_WAITING_VERSION);
  });
});
