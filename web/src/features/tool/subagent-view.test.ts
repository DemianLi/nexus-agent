import {
  THREAD_LOG_BUSY,
  THREAD_LOG_TOO_LARGE,
  THREAD_AT_CAPACITY,
  THREAD_HISTORY_TOO_DEEP,
  THREAD_ROOT_MISMATCH,
  THREAD_WRITER_HELD,
} from '@nexus/wire';
import type { Attribution, ConversationEntry, ToolEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import {
  THREAD_AT_CAPACITY_TEXT,
  THREAD_HISTORY_TOO_DEEP_TEXT,
  THREAD_LOG_BUSY_TEXT,
  THREAD_LOG_TOO_LARGE_TEXT,
  THREAD_ROOT_MISMATCH_TEXT,
  THREAD_WRITER_HELD_TEXT,
} from '@/shared/connection/refusal-text';

import {
  agentMessageCaption,
  canSendToSubagent,
  canStopSubagent,
  sendMessageSummary,
  sendMessageTitle,
  subagentLabel,
  subagentModelText,
  subagentNames,
  subagentPlaceholder,
  subagentRunState,
  subagentSendError,
  UNKNOWN_SUBAGENT_LABEL,
} from './subagent-view';

function tool(overrides: Partial<ToolEntry>): ToolEntry {
  return {
    kind: 'tool',
    id: 'tool-1',
    callId: 'call-1',
    name: 'subagent',
    input: '{}',
    status: 'done',
    attribution: { kind: 'root' },
    ...overrides,
  };
}

const delegated = (runId: string, subagentType: string, name = 'subagent'): ToolEntry =>
  tool({
    id: `tool-${runId}`,
    callId: `call-${runId}`,
    name,
    meta: { kind: 'background-subagent', runId, subagentType },
  });

describe('subagentNames', () => {
  it('從背景委派卡的 meta 收編號與名字；前景的、沒有 meta 的、別的工具都不收', () => {
    const entries: ConversationEntry[] = [
      delegated('bg-1', 'researcher'),
      delegated('bg-2', 'reviewer', 'task'),
      tool({ id: 'fg', name: 'task' }),
      tool({
        id: 'other',
        name: 'echo',
        meta: { kind: 'background-subagent', runId: 'bg-9', subagentType: 'x' },
      }),
    ];
    expect([...subagentNames(entries)]).toEqual([
      ['bg-1', 'researcher'],
      ['bg-2', 'reviewer'],
    ]);
  });
});

describe('subagentLabel', () => {
  const names = new Map([['bg-1', 'researcher']]);

  it('對得到就是名字，對不到（重新整理後委派卡不在）就說背景子代理，不猜', () => {
    expect(subagentLabel(names, 'bg-1')).toBe('researcher');
    expect(subagentLabel(names, 'bg-404')).toBe(UNKNOWN_SUBAGENT_LABEL);
    expect(subagentLabel(new Map([['bg-1', '']]), 'bg-1')).toBe(UNKNOWN_SUBAGENT_LABEL);
  });

  it('來信上面那一行', () => {
    expect(agentMessageCaption('researcher')).toBe('researcher 說');
  });
});

describe('send_message 的標題與摘要：同一個工具兩個方向', () => {
  const names = new Map([['bg-1', 'researcher']]);
  const root: Attribution = { kind: 'root' };
  const fromSubagent: Attribution = { kind: 'subagent', name: 'researcher', callId: 'c' };

  it('主對話傳給子代理：傳給誰（從委派卡對回名字）、訊息的第一行', () => {
    expect(sendMessageTitle(root)).toBe('傳訊給子代理');
    expect(sendMessageSummary('{"agent_id":"bg-1","message":"先看 A\\n再看 B"}', root, names)).toBe(
      '傳給 researcher：先看 A',
    );
  });

  it('編號對不到名字：說背景子代理，不把 bg-… 的編號端出來', () => {
    const summary = sendMessageSummary('{"agent_id":"bg-7","message":"嗨"}', root, names);
    expect(summary).toBe(`傳給 ${UNKNOWN_SUBAGENT_LABEL}：嗨`);
    expect(summary).not.toContain('bg-7');
  });

  it('子代理回報給主對話：標題與摘要都說主對話，不拿主對話的編號去對名字', () => {
    expect(sendMessageTitle(fromSubagent)).toBe('傳訊給主對話');
    expect(
      sendMessageSummary('{"agent_id":"root-session","message":"做完了"}', fromSubagent, names),
    ).toBe('傳給 主對話：做完了');
  });

  it('參數形狀不對（串流中途截斷、缺欄位、空白訊息）：沒有摘要，卡片退回通用的', () => {
    for (const input of ['{"agent_id":"bg-1","mess', '{"agent_id":"bg-1"}', '{"message":"嗨"}']) {
      expect(sendMessageSummary(input, root, names)).toBeUndefined();
    }
    expect(sendMessageSummary('{"agent_id":"bg-1","message":"  "}', root, names)).toBeUndefined();
    expect(sendMessageSummary('null', root, names)).toBeUndefined();
  });
});

describe('背景子代理的狀態與輸入框（#869）', () => {
  it('還沒收到快照是 unknown，收過而不在裡面是 closed', () => {
    expect(subagentRunState(null, 'bg-1')).toBe('unknown');
    expect(subagentRunState({}, 'bg-1')).toBe('closed');
    expect(subagentRunState({ 'bg-1': 'running' }, 'bg-1')).toBe('running');
    expect(subagentRunState({ 'bg-1': 'idle' }, 'bg-1')).toBe('idle');
    expect(subagentRunState({ 'bg-2': 'idle' }, 'bg-1')).toBe('closed');
  });

  it('佔位字：跑著與未知一樣，閒著說會喚醒，收線說結束', () => {
    expect(subagentPlaceholder('running')).toBe(subagentPlaceholder('unknown'));
    expect(subagentPlaceholder('idle')).toContain('喚醒');
    expect(subagentPlaceholder('closed')).toContain('結束');
  });

  it('只有收線或斷線才不能送；停止只在跑著（含未知）可按', () => {
    expect(canSendToSubagent('running', true)).toBe(true);
    expect(canSendToSubagent('idle', true)).toBe(true);
    expect(canSendToSubagent('unknown', true)).toBe(true);
    expect(canSendToSubagent('closed', true)).toBe(false);
    expect(canSendToSubagent('running', false)).toBe(false);
    expect(canStopSubagent('running')).toBe(true);
    expect(canStopSubagent('unknown')).toBe(true);
    expect(canStopSubagent('idle')).toBe(false);
    expect(canStopSubagent('closed')).toBe(false);
  });

  it('三個錯誤碼各一句，認不得的碼帶伺服器的話', () => {
    const lines = ['subagent_not_found', 'subagent_at_capacity', 'subagent_closed'].map((code) =>
      subagentSendError(code, 'x'),
    );
    expect(new Set(lines).size).toBe(3);
    expect(lines.join('')).not.toContain('x');
    expect(subagentSendError('internal_error', '壞了')).toContain('壞了');
  });

  it('主對話的日誌超過額度（#2203）：講那兩句，不接 server 的原文', () => {
    expect(subagentSendError(THREAD_LOG_TOO_LARGE, '115 MiB')).toBe(THREAD_LOG_TOO_LARGE_TEXT);
    expect(subagentSendError(THREAD_LOG_BUSY, '115 MiB')).toBe(THREAD_LOG_BUSY_TEXT);
  });

  it('主對話開在別的 home 或工作區（#2222）：講那一句，不接 server 的原文', () => {
    expect(subagentSendError(THREAD_ROOT_MISMATCH, 'home')).toBe(THREAD_ROOT_MISMATCH_TEXT);
  });

  it('主對話的 thread 數滿了、歷史太深：講專用那一句，不接 server 的原文', () => {
    expect(subagentSendError(THREAD_AT_CAPACITY, '3／3')).toBe(THREAD_AT_CAPACITY_TEXT);
    expect(subagentSendError(THREAD_HISTORY_TOO_DEEP, '第 7 顆')).toBe(
      THREAD_HISTORY_TOO_DEEP_TEXT,
    );
  });

  it('主對話被別的寫入者握著（#2214）：講那一句，不接 server 的原文', () => {
    expect(subagentSendError(THREAD_WRITER_HELD, '會話 alpha')).toBe(THREAD_WRITER_HELD_TEXT);
  });

  it('冷叫醒的三句照 PM 定的文案（#1271）；叫醒失敗帶原因，不疊兩個句號', () => {
    expect(subagentSendError('subagent_at_capacity', 'x')).toBe(
      '背景子代理同時執行的數量已滿，等其他子代理結束後再送。',
    );
    expect(subagentSendError('subagent_not_found', 'x')).toBe(
      '這個子代理無法再叫醒，只能查看它的對話。',
    );
    expect(subagentSendError('unknown_error', '租約被別的行程握著')).toBe(
      '叫醒失敗：租約被別的行程握著。可以再送一次。',
    );
    expect(subagentSendError('unknown_error', '日誌壞了。')).toBe(
      '叫醒失敗：日誌壞了。可以再送一次。',
    );
    expect(subagentSendError('thread_process_down', '對話行程沒起來')).toBe(
      '叫醒失敗：對話行程沒起來。可以再送一次。',
    );
  });
});

describe('委派卡上的模型那一行（#889）', () => {
  it('兩欄都有：模型加推理；今天只有 off，說「關閉」', () => {
    expect(
      subagentModelText({ model: 'nvidia/nemotron-3-super-120b-a12b', reasoningEffort: 'off' }),
    ).toBe('模型：nvidia/nemotron-3-super-120b-a12b（推理：關閉）');
  });

  it('只有模型：不加推理那一段', () => {
    expect(subagentModelText({ model: 'google/gemma-4-31b-it' })).toBe(
      '模型：google/gemma-4-31b-it',
    );
  });

  it('不認得的推理等級照原樣畫，不猜它的意思', () => {
    expect(subagentModelText({ model: 'm', reasoningEffort: 'high' })).toBe(
      '模型：m（推理：high）',
    );
  });

  it('兩欄都沒有（模型沒替它挑）：沒有這一行，不寫「跟著主對話」', () => {
    expect(subagentModelText({})).toBeUndefined();
  });

  it('只剩推理等級（資料不完整）：只說推理，不編模型名；空字串當沒有', () => {
    expect(subagentModelText({ reasoningEffort: 'off' })).toBe('推理：關閉');
    expect(subagentModelText({ model: '', reasoningEffort: '' })).toBeUndefined();
    expect(subagentModelText({ model: '', reasoningEffort: 'off' })).toBe('推理：關閉');
  });
});
