import { ToolMessage } from '@langchain/core/messages';
import { TIME_CONTEXT_MARKER } from '@nexus/plugin-time-context';
import { describe, expect, it } from 'vitest';

import { ScriptedChatModel } from '../../scripted-model.js';
import type { ScriptedTurn } from '../../scripted-model.js';
import { AIRLINE, BANKING_KNOWLEDGE, DOMAIN_PACK_BYTES_LIMIT, policySkillPath } from './domains.js';
import { FIXTURE_DOMAIN, fixtureDriver } from './driver.fixture.js';
import { EMPTY_REPLY, runTau2Trial } from './trial.js';
import type { Tau2TrialOptions } from './trial.js';

const READ_POLICY: ScriptedTurn = {
  content: '',
  toolCalls: [{ name: 'read_file', args: { file_path: policySkillPath(AIRLINE), limit: 1000 } }],
};
const LOOK_UP: ScriptedTurn = {
  content: '',
  toolCalls: [
    { name: 'mcp__airline__get_reservation_details', args: { reservation_id: 'ABC123' } },
  ],
};
const CANCEL: ScriptedTurn = {
  content: '',
  toolCalls: [{ name: 'mcp__airline__cancel_reservation', args: { reservation_id: 'ABC123' } }],
};

async function run(
  turns: readonly ScriptedTurn[],
  userLines: readonly string[],
  extra: Partial<Tau2TrialOptions> & {
    endAfterCalls?: number;
    endReason?: string;
    userToolBeforeLine?: number;
  } = {},
) {
  const model = new ScriptedChatModel({ turns });
  const driver = fixtureDriver(
    userLines,
    extra.endAfterCalls,
    extra.endReason,
    extra.userToolBeforeLine,
  );
  const trial = await runTau2Trial({
    driver,
    spec: AIRLINE,
    domain: FIXTURE_DOMAIN,
    taskId: '2',
    seed: 300,
    user: { model: 'unused', apiBase: 'http://127.0.0.1:1' },
    createModel: () => model,
    ...extra,
  });
  return { trial, model, driver };
}

const textOf = (messages: readonly { content: unknown }[]): string =>
  messages.map((message) => JSON.stringify(message.content)).join('\n');

describe('τ² 單題迴圈', () => {
  it('領域工具走 MCP、結果回到模型，多輪記得前一輪，政策從 skill 讀得到', async () => {
    const { trial, model, driver } = await run(
      [
        READ_POLICY,
        LOOK_UP,
        { content: '訂位 ABC123 可以取消，要取消嗎？' },
        CANCEL,
        { content: '已經幫您取消了。' },
      ],
      ['請幫我取消訂位 ABC123', '好的，請幫我取消'],
    );

    expect(trial.failure).toBeUndefined();
    expect(trial).toMatchObject({ status: 'graded', pass: true, dbMatch: true });
    expect(driver.executed.map((call) => call.name)).toEqual([
      'get_reservation_details',
      'cancel_reservation',
    ]);
    expect(trial.violations).toEqual({
      unconfirmedWrites: 0,
      textWithToolCall: 0,
      parallelToolCalls: 0,
    });
    expect(trial.replies).toEqual({ total: 2, nonZhTw: 0, empty: 0 });
    expect(trial.readPolicy).toBe(true);

    const first = textOf(model.prompts[0] ?? []);
    expect(first).toContain('<domain_pack>');
    expect(first).toContain(policySkillPath(AIRLINE));
    expect(
      (model.prompts[0] ?? []).filter(
        (message) => TIME_CONTEXT_MARKER in message.additional_kwargs,
      ),
    ).toEqual([]);
    expect(first).not.toContain('Fixture Policy');
    expect(textOf(model.prompts[1] ?? [])).toContain('Fixture Policy');

    const results = (model.prompts[2] ?? []).filter((message) => ToolMessage.isInstance(message));
    expect(textOf(results)).toContain('result of get_reservation_details');

    const second = textOf(model.prompts[3] ?? []);
    expect(second).toContain('請幫我取消訂位 ABC123');
    expect(second).toContain('可以取消，要取消嗎');
    expect(second).toContain('好的，請幫我取消');

    expect(model.boundToolNames).toContain('mcp__airline__cancel_reservation');
    expect(model.boundToolNames).not.toContain('ask_user_question');
  });

  it('拿掉政策 skill：模型讀不到政策', async () => {
    const { trial, model } = await run(
      [READ_POLICY, { content: '抱歉，我查不到規定。' }],
      ['請幫我取消訂位'],
      { withoutPolicySkill: true },
    );

    expect(trial.status).toBe('graded');
    expect(textOf(model.prompts[0] ?? [])).not.toContain(policySkillPath(AIRLINE));
    expect(textOf(model.prompts[1] ?? [])).not.toContain('Fixture Policy');
  });

  it('沒先取得同意就寫入、邊說話邊呼叫、英文回覆都記下來', async () => {
    const { trial } = await run(
      [{ ...CANCEL, content: '我幫您取消。' }, { content: 'Done, it is cancelled now.' }],
      ['請幫我取消訂位 ABC123'],
    );

    expect(trial).toMatchObject({ status: 'graded', pass: true });
    expect(trial.violations).toMatchObject({ unconfirmedWrites: 1, textWithToolCall: 1 });
    expect(trial.replies).toEqual({ total: 1, nonZhTw: 1, empty: 0 });
  });

  it('一次兩支領域呼叫：記一次並行違規，仍一支一支交給 τ²', async () => {
    const { trial, driver } = await run(
      [
        { content: '', toolCalls: [...(LOOK_UP.toolCalls ?? []), ...(CANCEL.toolCalls ?? [])] },
        { content: '完成。' },
      ],
      ['請幫我取消訂位 ABC123'],
    );

    expect(trial.violations?.parallelToolCalls).toBe(1);
    expect(driver.executed).toHaveLength(2);
    expect(trial.status).toBe('graded');
  });

  it('τ² 在模型這一輪中途結束：收成一次判分，不掛住', async () => {
    const { trial } = await run([LOOK_UP, { content: '不會用到。' }], ['查訂位'], {
      endAfterCalls: 1,
    });

    expect(trial).toMatchObject({ status: 'graded', terminationReason: 'max_steps' });
  });

  it('模型沒有回任何字：送占位字，記成空回覆', async () => {
    const { trial, driver } = await run([{ content: '' }], ['你好']);

    expect(trial.replies).toEqual({ total: 1, nonZhTw: 0, empty: 1 });
    expect(driver.commands).toContainEqual({ cmd: 'reply', content: EMPTY_REPLY });
  });

  it('使用者模擬器出錯收場：記成資料損失，不算沒過', async () => {
    const { trial } = await run([{ content: '您好。' }], ['你好'], { endReason: 'user_error' });

    expect(trial).toMatchObject({
      status: 'excluded',
      pass: null,
      terminationReason: 'user_error',
    });
  });

  it('模型那一輪拋錯：這一題記成資料損失，叫對方放棄', async () => {
    const { trial, driver } = await run([], ['你好']);

    expect(trial).toMatchObject({ status: 'excluded', pass: null });
    expect(driver.commands.at(-1)).toEqual({ cmd: 'abort' });
  });

  it('banking：過程違規不適用，環境參數帶給 τ²，讀的是自己的政策', async () => {
    const { trial, driver } = await run(
      [
        {
          content: '',
          toolCalls: [
            { name: 'read_file', args: { file_path: '/shared/skills/bank-policy/SKILL.md' } },
          ],
        },
        {
          content: '我幫您取消。',
          toolCalls: [
            { name: 'mcp__bank__cancel_reservation', args: { reservation_id: 'ABC123' } },
          ],
        },
        { content: '完成。' },
      ],
      ['請幫我取消訂位 ABC123'],
      { spec: BANKING_KNOWLEDGE },
    );

    expect(trial).toMatchObject({ status: 'graded', violations: null, readPolicy: true });
    expect(driver.commands[0]).toMatchObject({
      cmd: 'run',
      domain: 'banking_knowledge',
      envKwargs: { retrieval_variant: 'bm25' },
    });
  });

  it('模擬使用者自己呼叫工具：對話照常，那則訊息不蓋掉同意', async () => {
    const { trial } = await run(
      [{ content: '要取消 ABC123，確定嗎？' }, CANCEL, { content: '完成。' }],
      ['請幫我取消訂位 ABC123', '好的'],
      { userToolBeforeLine: 1 },
    );

    expect(trial).toMatchObject({ status: 'graded', pass: true });
    expect(trial.violations).toMatchObject({ unconfirmedWrites: 0 });
    expect(trial.messages).toContainEqual(expect.objectContaining({ role: 'user', content: null }));
  });

  it('兩個領域包都在上限內', () => {
    for (const spec of [AIRLINE, BANKING_KNOWLEDGE]) {
      expect(Buffer.byteLength(spec.domainPack, 'utf8')).toBeLessThanOrEqual(
        DOMAIN_PACK_BYTES_LIMIT,
      );
    }
  });
});
