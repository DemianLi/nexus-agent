import { createCommandsProvider } from '@nexus/commands/provider';
import { SessionLog } from '@nexus/core';
import type { LoggedMessage } from '@nexus/core';
import { Context } from '@nexus/cordis';
import Loader from '@nexus/cordis-plugin-loader';
import { FeedbackDurabilityUnavailableError, feedbackToken } from '@nexus/feedback';
import type { FeedbackService } from '@nexus/feedback';
import * as feedback from '@nexus/plugin-feedback';
import { FEEDBACK_USAGE } from '@nexus/plugin-feedback';
import { createSessionDurabilityProvider } from '@nexus/session/provider';
import { afterEach, describe, expect, it } from 'vitest';

import { adaptV2Module } from './v2-adapter.js';

const adapted = adaptV2Module(feedback);

const checkpoints: SessionLog[] = [];
const durability = {
  checkpoint: (log: SessionLog) => {
    checkpoints.push(log);
    return Promise.resolve();
  },
};
afterEach(() => {
  checkpoints.length = 0;
});

function ai(text: string, id?: string): LoggedMessage {
  return {
    type: 'ai',
    data: { content: text, ...(id === undefined ? {} : { id }) },
  } as LoggedMessage;
}

function logWithTurns(): { log: SessionLog; first: number; second: number } {
  const log = new SessionLog('feedback-test');
  const first = log.append('turn/start', { kind: 'message', text: '跑。' }).seq;
  log.append('assistant/message', { message: ai('', 'm-tool') });
  log.append('interrupt/raised', { interruptId: 'i1' });
  log.append('turn/end', {});
  log.append('turn/start', { kind: 'resume' });
  log.append('assistant/message', { message: ai('跑完了。', 'm-first') });
  log.append('turn/end', {});
  const second = log.append('turn/start', {
    kind: 'goal',
    text: '續。',
    goalId: 'g1' as never,
    revision: 1,
    round: 1,
  }).seq;
  log.append('assistant/message', { message: ai('續完了。', 'm-goal') });
  log.append('turn/end', {});
  return { log, first, second };
}

async function mount(
  config: unknown = { maxNoteBytes: 8192 },
  row = 'feedback',
  withDurability = true,
) {
  const commands = createCommandsProvider();
  const root = new Context();
  await root.plugin(Loader);
  Object.assign(root.loader.builtins, {
    commands: commands.Provider,
    'session-durability': createSessionDurabilityProvider(durability.checkpoint),
    feedback: adapted,
  });
  await root.loader.create({ id: 'commands', name: 'cordis:commands' } as never, null);
  if (withDurability) {
    await root.loader.create(
      { id: 'session-durability', name: 'cordis:session-durability' } as never,
      null,
    );
  }
  await root.loader.create({ id: row, name: 'cordis:feedback', config } as never, null);
  await root.loader.await();
  return {
    root,
    commands,
    service: root.get(feedbackToken.name) as
      (FeedbackService & { provider: string; contractVersion: string }) | undefined,
    dispose: () => root.fiber.dispose(),
  };
}

describe('卸載與缺依賴（真的提供者、真的 Loader）', () => {
  it('卸載那一列之後命令與服務都撤掉', async () => {
    const run = await mount();
    try {
      expect(run.commands.registrations()).toBeGreaterThan(0);
      await run.root.loader.remove('feedback');
      await run.root.loader.await();
      expect(run.commands.registrations()).toBe(0);
      expect(run.root.get(feedbackToken.name)).toBeUndefined();
    } finally {
      await run.dispose();
    }
  });

  it('缺 commands：停在 PENDING，不提供服務', async () => {
    const root = new Context();
    await root.plugin(Loader);
    Object.assign(root.loader.builtins, { feedback: adapted });
    try {
      await root.loader.create(
        { id: 'feedback', name: 'cordis:feedback', config: { maxNoteBytes: 8192 } } as never,
        null,
      );
      await root.loader.await();
      expect(root.loader.resolve('feedback').fiber?.ctx.fiber.state).toBe(0);
      expect(root.get(feedbackToken.name)).toBeUndefined();
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('掛上之後', () => {
  it('提供 messageFeedback 服務，歸屬是這一列、契約版本是定義套件的；命令登記在登記處，登記者是這一列', async () => {
    const run = await mount({ maxNoteBytes: 8192 }, 'feedback-row');
    try {
      expect(run.service?.provider).toBe('feedback-row');
      expect(run.service?.contractVersion).toBe(feedbackToken.version);
      expect(run.commands.entries().map((entry) => [entry.definition.name, entry.source])).toEqual([
        ['feedback', 'feedback-row'],
      ]);
    } finally {
      await run.dispose();
    }
  });

  it('**一次掛載一份服務**：兩棵樹各掛一次，兩邊的上限各自算各自的', async () => {
    const small = await mount({ maxNoteBytes: 4 });
    const large = await mount({ maxNoteBytes: 4096 });
    try {
      expect(small.service).toBeDefined();
      expect(large.service).toBeDefined();
      const log = new SessionLog('限額');
      const note = 'x'.repeat(100);
      expect(
        await small.service!.put(log, {
          messageId: '無',
          rating: 'positive',
          note,
          ifVersion: null,
        }),
      ).toMatchObject({ ok: false, error: { code: 'note-too-large', maxBytes: 4 } });
      expect(
        await large.service!.put(log, {
          messageId: '無',
          rating: 'positive',
          note,
          ifVersion: null,
        }),
      ).toMatchObject({ ok: false, error: { code: 'target-not-found' } });
    } finally {
      await small.dispose();
      await large.dispose();
    }
  });

  it('宿主沒提供落盤確認：這一列照樣掛、/feedback 照樣登記；評分在呼叫當下拒（每次呼叫才讀）', async () => {
    const run = await mount({ maxNoteBytes: 8192 }, 'feedback', false);
    try {
      expect(run.service).toBeDefined();
      expect(run.commands.entries().map((entry) => entry.definition.name)).toEqual(['feedback']);
      const { log } = logWithTurns();
      await expect(
        run.service!.put(log, { messageId: 'm-first', rating: 'positive', ifVersion: null }),
      ).rejects.toThrow(FeedbackDurabilityUnavailableError);
      await run.root.loader.create(
        { id: 'session-durability', name: 'cordis:session-durability' } as never,
        null,
      );
      await run.root.loader.await();
      expect(
        (await run.service!.put(log, { messageId: 'm-first', rating: 'positive', ifVersion: null }))
          .ok,
      ).toBe(true);
      expect(checkpoints).toEqual([log]);
    } finally {
      await run.dispose();
    }
  });

  it('這一列卸載之後，宿主手上的快照照樣能評分，落盤確認照樣讀得到（檔頭「宿主取的是快照」）', async () => {
    const run = await mount();
    try {
      const snapshot = run.service!;
      await run.root.loader.remove('feedback');
      await run.root.loader.await();
      expect(run.root.get(feedbackToken.name)).toBeUndefined();
      const { log } = logWithTurns();
      expect(
        (await snapshot.put(log, { messageId: 'm-first', rating: 'positive', ifVersion: null })).ok,
      ).toBe(true);
      expect(checkpoints).toEqual([log]);
    } finally {
      await run.dispose();
    }
  });

  it('設定驗不過：那一列起不來，服務與命令都沒有登記', async () => {
    const run = await mount({ maxNoteBytes: 0 });
    try {
      expect(run.service).toBeUndefined();
      expect(run.commands.registrations()).toBe(0);
    } finally {
      await run.dispose();
    }
  });

  it('列卸下之後：服務與命令都撤掉，但卸下前取到的那份仍能呼叫（宿主的快照，不碰 this.ctx）', async () => {
    const run = await mount({ maxNoteBytes: 16 });
    try {
      const snapshot = run.service!;
      const entry = run.root.loader.resolve('feedback');
      await entry.update({ disabled: true } as never);
      await run.root.loader.await();
      expect(run.root.get(feedbackToken.name)).toBeUndefined();
      expect(run.commands.registrations()).toBe(0);
      const { log } = logWithTurns();
      expect(
        (await snapshot.put(log, { messageId: 'm-first', rating: 'positive', ifVersion: null })).ok,
      ).toBe(true);
      expect(await snapshot.list(log)).toMatchObject({
        ok: true,
        value: { items: [{ messageId: 'm-first' }] },
      });
    } finally {
      await run.dispose();
    }
  });
});

describe('/feedback', () => {
  async function command() {
    const run = await mount({ maxNoteBytes: 8192 });
    const found = run.commands.entries().find((entry) => entry.definition.name === 'feedback');
    if (found === undefined) throw new Error('沒登記 /feedback');
    return { run, definition: found.definition };
  }
  const invoke = (rawInput: string, sessionLog: SessionLog) => ({
    commandId: 'c1',
    rawInput,
    signal: new AbortController().signal,
    sessionLog,
    attachments: [],
    steer: () => undefined,
  });

  it('空字串回用法說明、不記；recordInput 是 false', async () => {
    const { run, definition } = await command();
    try {
      expect(definition.recordInput).toBe(false);
      const log = new SessionLog('feedback-root');
      expect(await definition.handler(invoke('   ', log))).toEqual({
        kind: 'error',
        text: FEEDBACK_USAGE,
      });
      expect(log.events.filter((event) => event.type === 'feedback/record')).toEqual([]);
    } finally {
      await run.dispose();
    }
  });

  it('記在執行器交來的那份日誌上（#688）', async () => {
    const { run, definition } = await command();
    try {
      const log = new SessionLog('feedback-root');
      expect(await definition.handler(invoke('回答錯了', log))).toEqual({
        kind: 'success',
        text: '已記下對這個會話的回饋（feedback-root）。',
      });
      expect(log.events.filter((event) => event.type === 'feedback/record')).toHaveLength(1);
    } finally {
      await run.dispose();
    }
  });
});
