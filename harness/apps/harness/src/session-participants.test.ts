/**
 * `sessions` 通道的接線，**兩條進入點各驗一次**。
 *
 * 這一檔存在的理由與 [`session-log-paths.test.ts`](./session-log-paths.test.ts) 同型：
 * `@nexus/core` 那側的測試證得了 runner 對，證不了**兩條進入點真的呼叫它**。而這個通道
 * 漏掉任何一條的下場特別安靜——CLI 漏了就是打了指令沒反應，web 漏了就是每個 thread 的
 * 域狀態不存在，兩種都不會紅。
 *
 * @see [#126](https://github.com/DemianLi/nexus-agent/issues/126)
 */

import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { PassThrough } from 'node:stream';

import { createEchoPlugin } from './echo.fixture.js';
import { GOAL_CLEARED_MESSAGE, GOAL_COMMAND_NAME } from '@nexus/plugin-goal';
import { SessionRegistry } from '@nexus/core';
import { createWireClient } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { runCli } from './cli.js';
import { createCliAgent } from './assembly-root.js';
import { loopbackRequest, shippedModelRow, TEST_BROWSER_AUTH } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import { createWireHandler } from './wire-handler.js';
import { composeAttachSessions } from './session-attach.js';
import { createGoalPlugin, goalCoreOf } from './goal.fixture.js';
import { GOALS_SERVICE } from '@nexus/goal';

const MODEL = (): ScriptedChatModel => new ScriptedChatModel({ turns: [{ content: '好的。' }] });

/** 收 stdout / stderr 的 printer，形狀照 `cli.test.ts` 那份。 */
function recorder(): {
  printer: {
    log: (line: string) => void;
    error: (line: string) => void;
    write: (chunk: string) => void;
  };
  stdout: () => string;
  stderr: () => string;
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    printer: {
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      write: (chunk) => out.push(chunk),
    },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

describe('組裝點', () => {
  /**
   * **這一條是翻過面的。**
   *
   * 舊的斷言是「沒有人 join 就回 `undefined`」，理由是「沒有參與者就不要在熱路徑上多掛
   * 訂閱」。[#137](https://github.com/DemianLi/nexus-agent/issues/137) 之後那個理由不成立
   * 了：`attachSession` 現在同時把會話註冊表綁給**模型工具**（`registry.sessions.forCall`），
   * 而一個只註冊工具、沒有 `join` 任何參與者的 plugin 在舊的短路底下會永遠拿到「這次組裝
   * 沒接上會話」——一個看起來像設定問題的假象。
   *
   * 所以短路拿掉，這一條反過來釘住新的約定。**刪掉它才是錯的**：那樣的話哪天有人為了
   * 「省一個訂閱」把短路加回來，沒有東西會紅。
   */
  it('沒有人 join 也照樣接得起來——它同時是模型工具那條線', async () => {
    const { attachSession, dispose } = await createNexusAgent({
      model: MODEL(),
      plugins: [createEchoPlugin()],
    });
    const sessions = new SessionRegistry('none');
    try {
      const detach = attachSession(sessions);
      expect(detach).toBeTypeOf('function');
      detach();
    } finally {
      await dispose();
    }
  });

  it('有人 join 就接得起來，交出去的是呼叫端給的那一份日誌', async () => {
    const { attachSession, dispose, services } = await createNexusAgent({
      model: MODEL(),
      plugins: [createEchoPlugin(), createGoalPlugin()],
    });
    try {
      const goals = goalCoreOf(services.use(GOALS_SERVICE));
      const sessions = new SessionRegistry('one');
      const log = sessions.root;
      const detach = attachSession(sessions);
      expect(detach).toBeDefined();
      // **lazy**：接上日誌的那一刻不建服務，第一次被問到才建（#1486）。
      expect(goals.existingFor(log)).toBeUndefined();
      const service = goals.serviceFor(log);
      service.create({ objective: '接上了' });
      expect(log.events.map((event) => event.type)).toEqual(['goal/change']);
      detach();
      // 服務跟著日誌而不是跟著 `attachSession`：撤掉參與者之後同一份日誌問到的還是同一個。
      expect(goals.existingFor(log)).toBe(service);
    } finally {
      await dispose();
    }
  });
});

describe('CLI 那條', () => {
  it('`runCli` 真的接了——安裝當下寫的那一筆被檢查看到', async () => {
    // 觀測點是 fixture 裡那個一看到 `goal/change` 就吭聲的配套入口，理由見它的檔頭。
    // 這一行印得出來，同時證了四件事：參與者裝上了、它寫得動日誌、它在安裝當下就讀得
    // 回自己寫的東西（`GoalService.create()` append 完會立刻讀自己的折疊——`observe()`
    // 要是等這一輪裝完才生效，那一行會拋，參與者整個不算，這裡就是空的），以及參與者寫的那一筆
    // 被檢查看到了。**這一條證的是「有接上」，不是順序**：不變量 runner 接上時會重播日誌，所以
    // 順序反過來也印得出同一行（`session-attach.ts`）。
    const { printer, stderr } = recorder();
    await runCli({
      argv: ['--patch', 'src/cli-session-participant.patch.yml', '說點什麼'],
      input: new PassThrough(),
      output: new PassThrough(),
      printer,
    });
    expect(stderr()).toContain(
      '[不變量] invariant violated by "@nexus/goal-probe": 看到 goal/change',
    );
  });

  it('**REPL 裡打 `/goal` 真的動得了那一份日誌**——出貨清單，沒有任何 patch', async () => {
    // 這是 [#126](https://github.com/DemianLi/nexus-agent/issues/126) 在 CLI 這條路上的
    // 端到端驗收，而它必須走 `runCli`：上面那條證的是「參與者裝上了」，證不了「人打的
    // 那一行找得到它」。中間那一段是 `apply` 閉包裡的那一格，只有真的發派一次才走得到。
    const { printer, stdout } = recorder();
    const input = new PassThrough();
    input.end(`/${GOAL_COMMAND_NAME} 把測試修綠
/${GOAL_COMMAND_NAME}
/${GOAL_COMMAND_NAME} clear
/exit
`);
    await runCli({
      argv: ['--patch', OPTIONAL_ROWS_PATCH],
      input,
      output: new PassThrough(),
      printer,
    });

    const text = stdout();
    expect(text).toContain('目標建好了');
    expect(text).toContain('目標：把測試修綠');
    // 第二行是查看：狀態還在，代表它讀的是同一份折疊而不是每次重來。
    expect(text).toContain('狀態：進行中');
    expect(text).toContain(GOAL_CLEARED_MESSAGE);
    // **模型一次都沒被叫到**——命令不進模型。假模型的第一輪是回聲，它沒出現。
    expect(text).not.toContain('回聲：');
  });
});

describe('web 那條', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('每個 thread 的日誌各接一次——`wire-handler` 沒有把它丟掉', async () => {
    const built = await createCliAgent({ live: false }, [
      createEchoPlugin(),
      createGoalPlugin(),
      await shippedModelRow(),
    ]);
    if (built.goals === undefined) throw new Error('掛了 goal 就該拿得到服務');
    const goals = goalCoreOf(built.goals);
    const registries: SessionRegistry[] = [];
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      createAgent: async () => ({
        agent: built.agent,
        commands: built.commands,
        dispose: built.dispose,
        attachSessions: (registry, backgroundPort) => {
          registries.push(registry);
          return composeAttachSessions(built)(registry, backgroundPort);
        },
      }),
    });
    close = () => handler.close();
    const client = createWireClient({
      baseUrl: 'http://session-participants.test',
      fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
    });

    expect(registries).toEqual([]);
    await client.openEvents('t1');
    expect(registries).toHaveLength(1);
    await client.openEvents('t2');
    expect(registries).toHaveLength(2);
    // **一個 thread 一份日誌，所以是兩個服務不是一個**——這正是服務綁日誌而不是綁 registry 的理由。
    // lazy 之後「接上」不再建服務，所以這裡各問一次，看問出來的是兩個互不相干的實例。
    const [rootOne, rootTwo] = registries.map((registry) => registry.root);
    expect(goals.existingFor(rootOne!)).toBeUndefined();
    const one = goals.serviceFor(rootOne!);
    const two = goals.serviceFor(rootTwo!);
    expect(one).not.toBe(two);
    one.create({ objective: '第一條 thread 的目標' });
    expect(two.get()).toBeUndefined();
  });
});
