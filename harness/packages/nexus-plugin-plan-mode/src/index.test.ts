import { SystemMessage, ToolMessage } from '@langchain/core/messages';
import {
  applySections,
  CHANNEL_SERVICE,
  createHostServicesPlugin,
  createRegistry,
  createSessionRunner,
  loadPlugins,
  SessionLog,
  SessionRegistry,
  toolErrorOf,
} from '@nexus/core';
import type {
  AttachmentRef,
  CommandRegistrationPoint,
  CommandResult,
  InternalPluginRegistry,
  NexusPlugin,
  PluginEntry,
  PluginRegistry,
  SessionAddress,
  SessionEvent,
} from '@nexus/core';
import { runThreadSources, toLangChainTool } from '@nexus/tool-adapter';
import type { ToolThreadSource } from '@nexus/tools';
import { interrupt } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import * as planModeModule from './index.js';
import { createPlanModeState } from './plan-mode-state.js';
import {
  mountPlanMode,
  MAX_GUIDANCE_BYTES,
  planModeConfigSchema,
  EXIT_PLAN_MODE_TOOL_NAME,
  NOT_IN_PLAN_MODE_MESSAGE,
  PLAN_ALREADY_ACTIVE_MESSAGE,
  PLAN_APPROVE_LABEL,
  PLAN_APPROVED_MESSAGE,
  PLAN_REVIEW_QUESTION_ID,
  PLAN_ALREADY_INACTIVE_MESSAGE,
  PLAN_COMMAND_HINT,
  PLAN_COMMAND_NAME,
  PLAN_ENTERED_MESSAGE,
  PLAN_HEADING_REQUIRED_MESSAGE,
  PLAN_LEFT_MESSAGE,
  PLAN_POLICY_SECTION_NAME,
  PLAN_NO_CHANNEL_MESSAGE,
  PLAN_NO_REVIEWER_MESSAGE,
  PLAN_NOT_ATTACHED_MESSAGE,
  PLAN_NOT_ATTACHED_TOOL_MESSAGE,
  PLAN_OFF_ATTACHMENTS_MESSAGE,
  recordedPlanMode,
  RESUMED_PLAN_MODE_NOTICE,
} from './index.js';
import type { PlanModeConfig, PlanModePluginOptions } from './index.js';

/**
 * 測試用的計劃指引。**套件沒有預設值**（#1607，照 dsh：部署必給），出貨的那一句寫在 `harness/apps/harness/cordis.yml`；
 * 這個套件的測試不依賴那一句，只要有一句可以認得。
 */
const GUIDANCE = '你現在在計劃模式。先探索與設計，不要動手改東西。';

/** 載入一份清單。`exit_plan_mode` 是 `NexusTool`，註冊時要組裝點交的轉接器（產品路徑上是 `harness/apps/harness` 的 `agent-factory.ts`）。 */
function load(entries: readonly PluginEntry[]): ReturnType<typeof loadPlugins> {
  return loadPlugins(entries, createRegistry({ adaptTool: toLangChainTool }));
}

/**
 * 相容層外殼：一個條目掛 {@link mountPlanMode}，逐條 thread 的那一半經 `runThreadSources` 接上這條 thread。宿主那幾格照相容層的
 * registry 接，所以這個檔照舊用 `loadPlugins` 組。
 */
const planModeShell: NexusPlugin<PlanModeConfig> = {
  name: 'plan-mode',
  Config: planModeConfigSchema,
  async apply(registry, config) {
    const sources: ToolThreadSource[] = [];
    mountPlanMode(
      {
        registerTool: (tool) => void registry.tools.register(tool),
        registerCommand: (definition) => void registry.commands.register(definition),
        threadSource: (source) => void sources.push(source),
        forCall: (invocation) => registry.sessions.forCall(invocation),
        channel: () => registry.services.get(CHANNEL_SERVICE),
      },
      config,
    );
    await runThreadSources(
      registry,
      sources.map((threadSource) => ({ threadSource, services: [] })),
      { id: 'plan-mode', module: planModeShell },
    );
  },
};

/** 補上指引的外殼條目：這個檔的案例大多不關心指引寫什麼。 */
function planPlugin(options: Partial<PlanModePluginOptions> = {}): PluginEntry {
  return { plugin: planModeShell, config: { guidance: GUIDANCE, ...options } };
}

// `exit_plan_mode` 在本體裡呼叫 `interrupt()`，圖外呼叫會拋。這個檔只有「待關」那一組會走到它，
// 用替身直接回人的答案；真的中斷與 resume 在 `harness/apps/harness` 的 `plan-mode.test.ts` 與 `plan-review-wire.test.ts`。
vi.mock('@langchain/langgraph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@langchain/langgraph')>()),
  interrupt: vi.fn(),
}));

/**
 * 每個註冊表接上的第一份 root 日誌。命令的 `sessionLog` 由執行器交給 handler（#688），
 * 這裡用它當「執行器手上那一份」；一份都沒接的註冊表交一份沒人接的。
 */
const firstLogOf = new WeakMap<object, SessionLog>();

/** 直接跑 `/plan` 的 handler。REPL 那一層歸 `harness/apps/harness` 的測試。 */
async function runPlan(
  commands: Pick<CommandRegistrationPoint, 'find'>,
  rawInput: string,
  steer: (text: string, attachments?: readonly AttachmentRef[]) => void = () => undefined,
  attachments: readonly AttachmentRef[] = [],
): Promise<CommandResult> {
  const definition = commands.find(PLAN_COMMAND_NAME);
  if (definition === undefined) throw new Error('沒有註冊 /plan');
  return definition.handler({
    commandId: 'cmd-test',
    rawInput,
    attachments,
    signal: new AbortController().signal,
    sessionLog: firstLogOf.get(commands) ?? new SessionLog('unattached'),
    steer,
  });
}

/**
 * 把這次組裝接上一份 root 日誌，同組裝點的 `attachSession` 對參與者做的那一半。
 *
 * **warn 一律當失敗**：參與者壞掉只換來一行 warn（日誌自己的圍堵），不當失敗的話，一個
 * 折疊拋出來的實作在這裡會是綠的。
 */
function attach(registry: PluginRegistry, log: SessionLog): () => void {
  if (!firstLogOf.has(registry.commands)) firstLogOf.set(registry.commands, log);
  return createSessionRunner({
    address: { kind: 'root' },
    log,
    rootLog: log,
    installers: registry.sessions.installers(),
    warn: (message) => {
      throw new Error(`不該有 warn：${message}`);
    },
  });
}

/**
 * 一步：先派 `agent/pre-step`（計劃模式在這裡交出待關），再接上插件登記的段，同 fold 裡段在模型呼叫那一刻才判。
 * 回這一步送給模型的系統文字。`threadId` 是 pre-step 載荷的那一格，`checkpointNs` 給段認呼叫者。
 */
async function modelStepText(
  registry: InternalPluginRegistry,
  call: { readonly threadId?: string; readonly checkpointNs?: string } = {},
): Promise<string> {
  await registry.dispatch.waterfall(
    'agent/pre-step',
    { threadId: call.threadId, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'continue' }),
  );
  const configurable = {
    ...(call.threadId !== undefined && { thread_id: call.threadId }),
    ...(call.checkpointNs !== undefined && { checkpoint_ns: call.checkpointNs }),
  };
  const request = {
    systemMessage: new SystemMessage(''),
    ...(Object.keys(configurable).length > 0 && { runtime: { configurable } }),
  };
  return applySections(request, registry.prompt.sections()).systemMessage.text;
}

/** 建一個掛好、接上一份 root 日誌的計劃模式。`seed` 給了就是一份續接回來的日誌。 */
async function assemble(
  options?: Partial<PlanModePluginOptions>,
  seed?: readonly SessionEvent[],
): Promise<{ registry: InternalPluginRegistry; log: SessionLog }> {
  const { registry } = await load([planPlugin(options)]);
  const log = new SessionLog('plan', seed === undefined ? {} : { seed });
  attach(registry, log);
  return { registry, log };
}

/** 日誌上每一顆 `plan/mode` 的值，依序。 */
function modes(log: SessionLog): boolean[] {
  return log.events.flatMap((event) => (event.type === 'plan/mode' ? [event.data.active] : []));
}

const APPEND_FAILURE = '測試：plan/mode 寫不進去';

/** 讓這份日誌第一次寫 `plan/mode` 時拋錯，之後照常寫；別的種類一律照常。 */
function failPlanModeAppendOnce(log: SessionLog): { thrown(): number } {
  const append = log.append.bind(log);
  let thrown = 0;
  vi.spyOn(log, 'append').mockImplementation(((type, data, options) => {
    if (type === 'plan/mode' && thrown === 0) {
      thrown += 1;
      throw new Error(APPEND_FAILURE);
    }
    return append(type, data, options);
  }) as SessionLog['append']);
  return { thrown: () => thrown };
}

/** 上一個行程留下的日誌：開過一次計劃模式。 */
function earlierEvents(active: boolean): readonly SessionEvent[] {
  const earlier = new SessionLog('plan');
  earlier.append('plan/mode', { active });
  return earlier.events;
}

/**
 * **`exit_plan_mode` 工具本體那兩條沒生效的出口**（[#273](https://github.com/DemianLi/nexus-agent/issues/273)）。
 *
 * root 上模式外的那條也是本體擋的（#1276 以前有一層排在核准閘門之前的拒絕，拿掉了），驗收在
 * `harness/apps/harness/src/plan-mode.test.ts`。頭兩條在真的組裝裡不容易單獨量到，所以這裡直接叫本體。
 * 後兩條（#652）在問人之前就擋，所以不用真的圖也量得到。
 */
describe('exit_plan_mode 沒有生效時', () => {
  const CALL = {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    args: { plan: '# 計劃' },
    id: 'call-1',
    type: 'tool_call',
  };

  it('沒接日誌、在 subagent 裡：都是錯誤、不帶碼、文字是 `Error: ` 加原句', async () => {
    const { registry } = await load([planPlugin()]);
    const exit = registry.tools.effective().get(EXIT_PLAN_MODE_TOOL_NAME)?.value;
    const notAttached = await exit?.invoke(
      CALL as never,
      { configurable: { checkpoint_ns: 'tools:call-1' } } as never,
    );
    expect(verdictOf(notAttached)).toEqual({
      text: `Error: ${PLAN_NOT_ATTACHED_TOOL_MESSAGE}`,
      status: 'error',
      error: undefined,
      id: 'call-1',
    });

    registry.sessions.bind(new SessionRegistry('plan'));
    const notRoot = await exit?.invoke(
      CALL as never,
      { configurable: { checkpoint_ns: 'tools:spawn-1|tools:call-1' } } as never,
    );
    expect(verdictOf(notRoot)).toEqual({
      text: `Error: ${NOT_IN_PLAN_MODE_MESSAGE}`,
      status: 'error',
      error: undefined,
      id: 'call-1',
    });
  });

  /** 照 dsh 的先後：先看計劃是不是以 `#` 標題開頭，再看有沒有人可以回答。兩條都不寫日誌。 */
  it('計劃不是以 # 標題開頭、或沒有人可以回答：都在問人之前擋，模式不動', async () => {
    const { registry } = await load([
      createHostServicesPlugin({ channel: { kind: 'policy-never' } }),
      planPlugin({ startActive: true }),
    ]);
    const sessions = new SessionRegistry('plan');
    registry.sessions.bind(sessions);
    attach(registry, sessions.root);
    const exit = registry.tools.effective().get(EXIT_PLAN_MODE_TOOL_NAME)?.value;
    const root = { configurable: { checkpoint_ns: 'tools:call-1' } } as never;

    for (const plan of ['計劃', '  ', '#計劃', '# ']) {
      const refused = await exit?.invoke({ ...CALL, args: { plan } } as never, root);
      expect(verdictOf(refused)).toMatchObject({
        text: `Error: ${PLAN_HEADING_REQUIRED_MESSAGE}`,
        error: undefined,
      });
    }
    // 開頭的空白照 dsh 先修掉再判。
    const noReviewer = await exit?.invoke(
      { ...CALL, args: { plan: '\n  # 計劃\n\n先看再改。' } } as never,
      root,
    );
    expect(verdictOf(noReviewer)).toEqual({
      text: `Error: ${PLAN_NO_REVIEWER_MESSAGE}`,
      status: 'error',
      error: undefined,
      id: 'call-1',
    });
    expect(sessions.root.events.filter((event) => event.type === 'plan/mode')).toEqual([]);
  });

  /** 照 `approvalChannel` 契約與 ask-user（#669）：組裝點沒提供答題管道，**不當作有人在**，問人之前就拒絕。 */
  it('組裝點沒提供答題管道：拒絕，不發中斷，模式不動', async () => {
    vi.mocked(interrupt).mockClear();
    const { registry } = await load([planPlugin({ startActive: true })]);
    const sessions = new SessionRegistry('plan');
    registry.sessions.bind(sessions);
    attach(registry, sessions.root);
    const exit = registry.tools.effective().get(EXIT_PLAN_MODE_TOOL_NAME)?.value;

    const refused = await exit?.invoke(
      CALL as never,
      { configurable: { checkpoint_ns: 'tools:call-1' } } as never,
    );
    expect(verdictOf(refused)).toEqual({
      text: `Error: ${PLAN_NO_CHANNEL_MESSAGE}`,
      status: 'error',
      error: undefined,
      id: 'call-1',
    });
    expect(vi.mocked(interrupt)).not.toHaveBeenCalled();
    expect(modes(sessions.root)).toEqual([]);
  });
});

/**
 * 薄測試：斷言 `apply` 往那幾個註冊點放了東西，而且只聽 `agent/pre-step` 一個事件、沒有 middleware。
 *
 * 計劃模式**真的有沒有作用**的驗收在組裝點（`harness/apps/harness` 的 `plan-mode.test.ts`）
 * ——那裡看的是模型收到的 prompt 與跑完之後的日誌，這裡看的是 registry 的內容、`/plan` 的提示與交出的待關。
 */
describe('計劃模式的組裝', () => {
  it('五個註冊點都放了東西，核准閘門一位都沒有', async () => {
    const { registry } = await load([planPlugin()]);

    expect(registry.sessions.installers()).toHaveLength(1);
    expect([...registry.tools.effective().keys()]).toContain(EXIT_PLAN_MODE_TOOL_NAME);
    // 交出待關聽 `agent/pre-step`、補回 `name` 歸 core（#2358）：這個 plugin 沒有 middleware。
    expect(registry.middleware.list()).toEqual([]);
    // 指引是一段（#2414），不在 middleware 裡。
    expect(registry.prompt.sections().map((section) => section.name)).toEqual([
      PLAN_POLICY_SECTION_NAME,
    ]);
    // **翻過來的絆索**（#652）：以前這裡是 1，`exit_plan_mode` 走核准。它改走提問通道之後，
    // 這個 plugin 不該再有任何一位閘門——有的話，計劃又會變成一張核准卡。
    expect(registry.approvals.listeners()).toEqual([]);
    expect(registry.commands.list().map((entry) => entry.name)).toEqual([PLAN_COMMAND_NAME]);
  });

  /** 收得下自由訊息之後，提示字串跟 dsh 一樣（#776）。 */
  it('提示是 [off|message]', async () => {
    const { registry } = await load([planPlugin()]);

    expect(registry.commands.list()[0]?.input?.hint).toBe(PLAN_COMMAND_HINT);
    expect(PLAN_COMMAND_HINT).toBe('[off|message]');
  });

  /** 模式外拒絕只在工具本體裡。匯流排上只有一位監聽者：交出待關的那一位。 */
  it('只聽 agent/pre-step 一個事件', async () => {
    const { registry } = await load([planPlugin()]);

    expect(registry.events.listeners().map((info) => info.name)).toEqual(['agent/pre-step']);
  });
});

/** 模型看到的字、狀態、碼與 id。 */
function verdictOf(result: unknown): Record<string, unknown> {
  if (!ToolMessage.isInstance(result)) throw new Error(`回的不是一則工具訊息：${String(result)}`);
  return {
    text: String(result.content),
    status: result.status,
    error: toolErrorOf(result),
    id: result.tool_call_id,
  };
}

/**
 * **同意之後模式在下一個模型步驟之前才關**（#652，照 dsh 的 `pendingIntents`）。
 *
 * 真的圖上「工具結果之後、下一次回覆之前」那條順序在 `harness/apps/harness` 的 `plan-mode.test.ts` 量；這裡量真的圖
 * 很難排出來的兩格：子代理的模型呼叫交不出 root 的待關，以及同意之後、下一步之前人打的 `/plan` 把待關丟掉
 * （產品路徑上是「同意之後那一輪被停掉」）。
 */
describe('同意之後的待關', () => {
  const CALL = {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    args: { plan: '# 計劃' },
    id: 'call-1',
    type: 'tool_call',
  };

  /** 掛好、接上、停在計劃模式裡，替身讓 `exit_plan_mode` 拿到「同意」。 */
  async function approved(): Promise<{
    registry: InternalPluginRegistry;
    log: SessionLog;
    modelStep: (threadId: string, checkpointNs: string) => Promise<string>;
  }> {
    vi.mocked(interrupt).mockReturnValue({
      answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_APPROVE_LABEL] }],
    });
    const { registry } = await load([
      createHostServicesPlugin({ channel: { kind: 'human' } }),
      planPlugin({ startActive: true }),
    ]);
    const sessions = new SessionRegistry('plan');
    registry.sessions.bind(sessions);
    attach(registry, sessions.root);
    const exit = registry.tools.effective().get(EXIT_PLAN_MODE_TOOL_NAME)?.value;
    const result = await exit?.invoke(
      CALL as never,
      { configurable: { checkpoint_ns: 'tools:call-1' } } as never,
    );
    expect(verdictOf(result)).toMatchObject({ text: PLAN_APPROVED_MESSAGE, status: 'success' });
    // 一步：回傳這一步的系統文字（指引在不在）。root 日誌的 id 是 `plan`，就是這條 thread 的 id。
    const modelStep = (threadId: string, checkpointNs: string): Promise<string> =>
      modelStepText(registry, { threadId, checkpointNs });
    return { registry, log: sessions.root, modelStep };
  }

  it('工具回成功時模式還開著；子代理的步驟交不出它；root 的下一步交出去，只交一次', async () => {
    const { log, modelStep } = await approved();
    expect(modes(log)).toEqual([]);

    // 子代理那一步：thread id 是 `<root>/<runId>`。宿主今天只在 root 派 pre-step，這一條釘的是監聽者自己認 root，不靠宿主。
    expect(await modelStep('plan/spawn-1', 'tools:spawn-1|model_request:a')).toBe('');
    expect(modes(log)).toEqual([]);
    // 別條 thread 的 root 那一步也交不出這一條的待關。
    await modelStep('other-thread', 'model_request:a');
    expect(modes(log)).toEqual([]);

    expect(await modelStep('plan', 'model_request:b')).not.toContain(GUIDANCE);
    expect(modes(log)).toEqual([false]);
    await modelStep('plan', 'model_request:c');
    expect(modes(log)).toEqual([false]);
  });

  it('那一步已經中止：待關不交，留到下一步', async () => {
    const { registry, log, modelStep } = await approved();
    const aborted = new AbortController();
    aborted.abort();
    await registry.dispatch.waterfall(
      'agent/pre-step',
      { threadId: 'plan', step: 2, signal: aborted.signal },
      async () => ({ kind: 'continue' }),
    );
    expect(modes(log)).toEqual([]);

    expect(await modelStep('plan', 'model_request:b')).not.toContain(GUIDANCE);
    expect(modes(log)).toEqual([false]);
  });

  it('寫 plan/mode 拋錯：那一步照常往下、還有指引，記一行 warn；待關留著，下一步交出', async () => {
    const { registry, log, modelStep } = await approved();
    const failing = failPlanModeAppendOnce(log);

    expect(await modelStep('plan', 'model_request:b')).toContain(GUIDANCE);
    expect(failing.thrown()).toBe(1);
    expect(modes(log)).toEqual([]);
    expect(registry.logger.warnings().map((warning) => warning.message)).toEqual([
      expect.stringContaining(APPEND_FAILURE),
    ]);

    expect(await modelStep('plan', 'model_request:c')).not.toContain(GUIDANCE);
    expect(modes(log)).toEqual([false]);
    await modelStep('plan', 'model_request:d');
    expect(modes(log)).toEqual([false]);
  });

  it('同意之後打 /plan off、寫 plan/mode 拋錯：命令拋出去，待關留著，下一步交出', async () => {
    const { registry, log, modelStep } = await approved();
    failPlanModeAppendOnce(log);

    await expect(runPlan(registry.commands, 'off')).rejects.toThrow(APPEND_FAILURE);
    expect(modes(log)).toEqual([]);

    expect(await modelStep('plan', 'model_request:b')).not.toContain(GUIDANCE);
    expect(modes(log)).toEqual([false]);
  });

  it('同意之後、下一步之前打 /plan：待關被丟掉，模式留著，下一步照樣有指引', async () => {
    const { registry, log, modelStep } = await approved();

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
    expect(await modelStep('plan', 'model_request:b')).toContain(GUIDANCE);
    expect(modes(log)).toEqual([]);
  });

  it('同意之後、下一步之前打 /plan off：照常關，下一步不會再寫第二顆', async () => {
    const { registry, log, modelStep } = await approved();

    expect(await runPlan(registry.commands, 'off')).toEqual({
      kind: 'success',
      text: PLAN_LEFT_MESSAGE,
    });
    await modelStep('plan', 'model_request:b');
    expect(modes(log)).toEqual([false]);
  });
});

/**
 * **卸下再載入，接回同一份日誌**：模式照日誌上的 `plan/mode` 接回來，同意之後排著的待關不跨過去。
 *
 * 卸下的兩種樣子都量：卸下時有收掉接線，與沒收（舊的那一次組裝留著、新的一次接上同一份日誌）。新的那一次的下一步都不寫
 * `plan/mode false`。
 */
describe('卸下再載入同一份日誌', () => {
  const CALL = {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    args: { plan: '# 計劃' },
    id: 'call-1',
    type: 'tool_call',
  };

  async function mounted(sessions: SessionRegistry): Promise<{
    registry: InternalPluginRegistry;
    detach: () => void;
  }> {
    const { registry } = await load([
      createHostServicesPlugin({ channel: { kind: 'human' } }),
      planPlugin(),
    ]);
    registry.sessions.bind(sessions);
    return { registry, detach: attach(registry, sessions.root) };
  }

  it.each([
    ['卸下時收掉接線', true],
    ['卸下時沒收接線', false],
  ] as const)('%s：模式接回來還開著，待關沒有跨過去', async (_label, detachOnUnload) => {
    vi.mocked(interrupt).mockReturnValue({
      answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_APPROVE_LABEL] }],
    });
    const sessions = new SessionRegistry('plan');
    const first = await mounted(sessions);
    expect(await runPlan(first.registry.commands, '')).toMatchObject({ kind: 'success' });
    const exit = first.registry.tools.effective().get(EXIT_PLAN_MODE_TOOL_NAME)?.value;
    const result = await exit?.invoke(
      CALL as never,
      { configurable: { checkpoint_ns: 'tools:call-1' } } as never,
    );
    expect(verdictOf(result)).toMatchObject({ text: PLAN_APPROVED_MESSAGE, status: 'success' });
    if (detachOnUnload) first.detach();

    const second = await mounted(sessions);
    expect(
      await modelStepText(second.registry, { threadId: 'plan', checkpointNs: 'model_request:b' }),
    ).toContain(GUIDANCE);
    expect(modes(sessions.root)).toEqual([true]);
    expect(await runPlan(second.registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
    second.detach();
    if (!detachOnUnload) first.detach();
  });
});

/**
 * `/plan` 的兩個結果，**兩個都要到得了**，而且 `committed` **當場就在日誌上**。
 *
 * `queued` 與 `cancelled` 不在裡面是刻意的（見 `index.ts` 檔頭）：兩個都要「輪還開著、
 * 選擇排著還沒提交」才成立，而命令永遠跑在兩輪之間、選擇當場提交。
 */
describe('/plan 的結果', () => {
  it('進、退、再退：committed → committed → noop，日誌上剛好兩顆', async () => {
    const { registry, log } = await assemble();

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
    expect(modes(log)).toEqual([true]);
    expect(await runPlan(registry.commands, ' off')).toEqual({
      kind: 'success',
      text: PLAN_LEFT_MESSAGE,
    });
    expect(await runPlan(registry.commands, ' off')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_INACTIVE_MESSAGE,
    });
    expect(modes(log)).toEqual([true, false]);
  });

  /**
   * **上一版在這裡回 `cancelled`。** 那時選擇要等下一次 `beforeAgent` 才交出去，中間沒有
   * 一輪的話第二次是「收回來」。現在選擇當場寫進日誌，沒有東西排著可以收——兩次都是真的。
   */
  it('/plan 之後緊接著 /plan off 是兩次 committed，不是 cancelled', async () => {
    const { registry, log } = await assemble();

    await runPlan(registry.commands, '');
    expect(await runPlan(registry.commands, 'off')).toEqual({
      kind: 'success',
      text: PLAN_LEFT_MESSAGE,
    });
    expect(modes(log)).toEqual([true, false]);
  });

  it('同一個方向按第二次是 noop，而且不寫日誌', async () => {
    const { registry, log } = await assemble({ startActive: true });

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
    expect(modes(log)).toEqual([]);
  });
});

/**
 * `/plan <message>`（[#776](https://github.com/DemianLi/nexus-agent/issues/776)）：`off` 以外都是進入，
 * 非空的部分交給宿主的 `steer`，同 dsh。
 */
describe('/plan <message>', () => {
  it('進入並 steer 那句話（去掉頭尾空白），回的還是「開了」', async () => {
    const { registry, log } = await assemble();
    const steered: string[] = [];

    expect(
      await runPlan(registry.commands, '  幫我規劃遷移  ', (text) => steered.push(text)),
    ).toEqual({ kind: 'success', text: PLAN_ENTERED_MESSAGE });
    expect(steered).toEqual(['幫我規劃遷移']);
    expect(modes(log)).toEqual([true]);
  });

  it('本來就在計劃模式：話照送，回「已經在裡面」，不多寫一顆 plan/mode', async () => {
    const { registry, log } = await assemble();
    await runPlan(registry.commands, '');
    const steered: string[] = [];

    expect(await runPlan(registry.commands, '換個方向', (text) => steered.push(text))).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
    expect(steered).toEqual(['換個方向']);
    expect(modes(log)).toEqual([true]);
  });

  it('不帶話、`off` 都不 steer', async () => {
    const { registry } = await assemble();
    const steered: string[] = [];
    const steer = (text: string): void => void steered.push(text);

    await runPlan(registry.commands, '', steer);
    await runPlan(registry.commands, '   ', steer);
    await runPlan(registry.commands, ' off ', steer);
    expect(steered).toEqual([]);
  });

  /**
   * **`off` 以外都是訊息，同 dsh。** `/plan of`（打錯的 `off`）與 `/plan off 再說`
   * 都是進計劃模式並把整句送出去——以前 `of` 回 error，那條翻過面了。
   */
  it('`of`、`off 再說` 是訊息，不是離開', async () => {
    const { registry, log } = await assemble();
    const steered: string[] = [];
    const steer = (text: string): void => void steered.push(text);

    await runPlan(registry.commands, ' of', steer);
    await runPlan(registry.commands, 'off 再說', steer);
    expect(steered).toEqual(['of', 'off 再說']);
    expect(modes(log)).toEqual([true]);
  });

  /**
   * **宿主拒收就什麼都不改。** steer 排在動任何東西之前，所以被拒收的命令沒有寫 `plan/mode`，
   * 也沒有丟掉 `exit_plan_mode` 排著的待關（那是命令成功才做的事）。
   */
  it('宿主拒收那句話：例外冒出去，模式沒動', async () => {
    const { registry, log } = await assemble();
    const refuse = (): void => {
      throw new Error('這句話不收');
    };

    await expect(runPlan(registry.commands, '幫我', refuse)).rejects.toThrow('這句話不收');
    expect(modes(log)).toEqual([]);
    // 沒改到模式：下一次 `/plan` 仍然是「開了」而不是「已經在裡面」。
    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
  });
});

/**
 * `/plan` 收附件（[#1607](https://github.com/DemianLi/nexus-agent/issues/1607)，照 dsh `plan-mode/src/index.ts:228-275`）。
 * 沒宣告 `input.attachments` 的命令，執行器在 handler 之前就落定成 `error`（`@nexus/plugin-commands` 的測試）；
 * 所以「宣告了」本身就是一條要釘的合約。
 */
describe('/plan 附件', () => {
  const image: AttachmentRef = {
    type: 'image',
    attachmentId: `sha256:${'a'.repeat(64)}`,
    mediaType: 'image/png',
    bytes: 3,
    width: 1,
    height: 1,
  };
  const sent: { text: string; attachments?: readonly AttachmentRef[] }[] = [];
  const steer = (text: string, attachments?: readonly AttachmentRef[]): void => {
    sent.push({ text, ...(attachments === undefined ? {} : { attachments }) });
  };

  it('命令宣告收附件', async () => {
    const { registry } = await assemble();
    expect(registry.commands.find(PLAN_COMMAND_NAME)?.input?.attachments).toBe(true);
  });

  it('`/plan <字>`＋附件：進入，字與附件一起 steer', async () => {
    sent.length = 0;
    const { registry, log } = await assemble();

    expect(await runPlan(registry.commands, '看這張圖', steer, [image])).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
    expect(sent).toEqual([{ text: '看這張圖', attachments: [image] }]);
    expect(modes(log)).toEqual([true]);
  });

  it('**只有附件、沒有字的 `/plan`** 照樣進入並 steer（字是空字串）', async () => {
    sent.length = 0;
    const { registry, log } = await assemble();

    expect(await runPlan(registry.commands, '', steer, [image])).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
    expect(sent).toEqual([{ text: '', attachments: [image] }]);
    expect(modes(log)).toEqual([true]);
  });

  it('`/plan off`＋附件：error，不 steer、不動模式、不丟排著的待關', async () => {
    sent.length = 0;
    const { registry, log } = await assemble({ startActive: true });

    expect(await runPlan(registry.commands, 'off', steer, [image])).toEqual({
      kind: 'error',
      text: PLAN_OFF_ATTACHMENTS_MESSAGE,
    });
    expect(sent).toEqual([]);
    expect(modes(log)).toEqual([]);
  });

  it('`/plan off` 沒帶附件照舊關得掉', async () => {
    sent.length = 0;
    const { registry, log } = await assemble();
    await runPlan(registry.commands, '');
    expect(await runPlan(registry.commands, 'off', steer, [])).toEqual({
      kind: 'success',
      text: PLAN_LEFT_MESSAGE,
    });
    expect(modes(log)).toEqual([true, false]);
  });

  it('沒接會話日誌：帶附件的 /plan 也不 steer', async () => {
    sent.length = 0;
    const { registry } = await load([planPlugin()]);
    expect(await runPlan(registry.commands, '', steer, [image])).toEqual({
      kind: 'error',
      text: PLAN_NOT_ATTACHED_MESSAGE,
    });
    expect(sent).toEqual([]);
  });
});

/**
 * **沒有日誌的組裝寫不動模式，而它要說出來。** 命令在接線之前就註冊好了，所以這條路
 * 走得到——回「開了」而什麼都沒發生，比回一句錯更糟。接了不只一份時，命令改的是執行器交來的那一份（表以會話為鍵）。
 */
describe('沒接、或接了不只一份', () => {
  it('沒接會話日誌：/plan 說得出原因', async () => {
    const { registry } = await load([planPlugin()]);

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'error',
      text: PLAN_NOT_ATTACHED_MESSAGE,
    });
  });

  /** 沒接上的命令不能開輪：話留在原地，沒有東西被送出去。 */
  it('沒接會話日誌時，帶話的 /plan 不 steer', async () => {
    const { registry } = await load([planPlugin()]);
    const steered: string[] = [];

    expect(await runPlan(registry.commands, '幫我', (text) => steered.push(text))).toEqual({
      kind: 'error',
      text: PLAN_NOT_ATTACHED_MESSAGE,
    });
    expect(steered).toEqual([]);
  });

  /** 表以會話為鍵（#1486 Q1 (a)、Q2 (a)，同 goal）：命令改的是執行器交來的那一份，接了幾份都一樣。 */
  it('接了兩份：各自改執行器交來的那一份，另一份不動', async () => {
    const { registry } = await load([planPlugin()]);
    const first = new SessionLog('plan-a');
    const second = new SessionLog('plan-b');
    attach(registry, first);
    attach(registry, second);
    const definition = registry.commands.find(PLAN_COMMAND_NAME);

    const onSecond = await definition?.handler({
      commandId: 'cmd-second',
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
      sessionLog: second,
      steer: () => undefined,
    });
    expect(onSecond).toEqual({ kind: 'success', text: PLAN_ENTERED_MESSAGE });
    expect(modes(first)).toEqual([]);
    expect(modes(second)).toEqual([true]);

    expect(await runPlan(registry.commands, 'off')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_INACTIVE_MESSAGE,
    });
    expect(modes(first)).toEqual([]);
  });

  /**
   * 認不出呼叫者時的退路（段的 `text` 也走 `registry.sessions.forCall`）：剛好接一份就讀它，接了兩份就退回初值，**不猜**——猜一份的話指引會照著別人的模式夾。
   */
  it('認不出呼叫者：接一份讀它的模式，接兩份退回初值', async () => {
    const { registry } = await load([planPlugin()]);
    const guided = async (): Promise<boolean> =>
      (await modelStepText(registry)) === `\n${GUIDANCE}`;
    const first = new SessionLog('plan-a');
    attach(registry, first);
    await runPlan(registry.commands, '');
    expect(await guided()).toBe(true);

    attach(registry, new SessionLog('plan-b'));
    expect(await guided()).toBe(false);
  });

  it('收掉接線之後回到沒接的樣子', async () => {
    const { registry } = await load([planPlugin()]);
    const detach = attach(registry, new SessionLog('plan'));
    detach();

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'error',
      text: PLAN_NOT_ATTACHED_MESSAGE,
    });
  });
});

/**
 * **續接回來的日誌折得出上一次的模式——而且要熬過 `session/end-seed`。**
 *
 * 別的配套入口都在那顆標記上重設開關，所以「在 end-seed 歸零」是這一帶最順手寫錯的那一種。
 * seed 開出來的日誌結尾一定有一顆 end-seed，這一組的每一條都跨過它。
 */
describe('續接回來的日誌', () => {
  it('上一次開著：接回來還開著，/plan 是 noop', async () => {
    const { registry, log } = await assemble({}, earlierEvents(true));

    expect(log.events.at(-1)?.type).toBe('session/end-seed');
    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
  });

  /** `startActive` 只是初值：日誌上有過 `plan/mode`，就由最後那一顆說了算。 */
  it('上一次關掉了：startActive 開著也管不到', async () => {
    const { registry } = await assemble({ startActive: true }, earlierEvents(false));

    expect(await runPlan(registry.commands, 'off')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_INACTIVE_MESSAGE,
    });
  });

  it('一顆 plan/mode 都沒有的舊日誌：從 startActive 起算', async () => {
    const earlier = new SessionLog('plan');
    earlier.append('turn/start', { kind: 'message', text: '一' });
    earlier.append('turn/end', {});
    const { registry } = await assemble({ startActive: true }, earlier.events);

    expect(await runPlan(registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ALREADY_ACTIVE_MESSAGE,
    });
  });
});

describe('recordedPlanMode', () => {
  it('最後一顆說了算，跨得過 end-seed；一顆都沒有是 undefined', () => {
    const log = new SessionLog('plan', { seed: earlierEvents(true) });
    expect(recordedPlanMode(log.events)).toBe(true);
    log.append('plan/mode', { active: false });
    expect(recordedPlanMode(log.events)).toBe(false);
    expect(recordedPlanMode([])).toBeUndefined();
  });
});

/**
 * **兩次組裝、兩份日誌，模式互不相干。**
 *
 * 模式與待關以 root 日誌為鍵，住在一次掛載一份的狀態表（`plan-mode-state.ts`）。鍵錯了**不會拋任何東西**——兩次組裝共用一份，
 * 症狀是一個 thread 的模式開到另一個 thread 上。所以要有人釘著。
 */
describe('模式的作用範圍', () => {
  it('同一個 plugin 物件組兩次，兩邊的模式互不相干', async () => {
    const plugin = planPlugin();
    const first = await load([plugin]);
    const second = await load([plugin]);
    const firstLog = new SessionLog('plan-a');
    const secondLog = new SessionLog('plan-b');
    attach(first.registry, firstLog);
    attach(second.registry, secondLog);

    expect(await runPlan(first.registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
    // 串台的話這裡會是 `PLAN_ALREADY_ACTIVE_MESSAGE`。
    expect(await runPlan(second.registry.commands, '')).toEqual({
      kind: 'success',
      text: PLAN_ENTERED_MESSAGE,
    });
    expect(modes(firstLog)).toEqual([true]);
    expect(modes(secondLog)).toEqual([true]);
  });
});

describe('設定（#453）', () => {
  it('只有模式的初值有預設（關的）；指引沒有——部署必給', () => {
    expect(planModeConfigSchema.parse({ guidance: GUIDANCE })).toEqual({
      guidance: GUIDANCE,
      startActive: false,
    });
  });

  it('指引超過 16384 個 UTF-8 位元組在載入時失敗；剛好 16384 收（#2777）', () => {
    expect(MAX_GUIDANCE_BYTES).toBe(16384);
    expect(planModeConfigSchema.safeParse({ guidance: '字'.repeat(5461) + 'a' }).success).toBe(
      true,
    );
    const over = planModeConfigSchema.safeParse({ guidance: '字'.repeat(5461) + 'ab' });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain('guidance 超過 16384 個 UTF-8 位元組');
  });

  /** #1607（驗收 8），照 dsh `resolveConfig`：缺席與空白都在載入時失敗，訊息指得到欄位。 */
  it.each([
    ['缺席', {}],
    ['空字串', { guidance: '' }],
    ['只有空白', { guidance: '   \n\t ' }],
  ] as const)('指引%s：載入失敗，訊息帶 `<id> (<name>)` 與 guidance', async (_label, config) => {
    const bad = [{ plugin: planModeShell, config }];
    await expect(load(bad)).rejects.toThrow('plan-mode#0 (plan-mode)');
    await expect(load(bad)).rejects.toThrow('guidance');
  });

  it('合法的覆寫會生效——夾進 prompt 的是部署給的那份原樣文本', async () => {
    const guidance = '這一台只准先講清楚要做什麼。';
    const { registry } = await assemble({ guidance, startActive: true });
    const seen = await modelStepText(registry);

    expect(seen).toBe(`\n${guidance}`);
    expect(seen).not.toContain(GUIDANCE);
  });

  it('型別錯就讓載入失敗，訊息帶 `<id> (<name>)` 與欄位路徑', async () => {
    const bad = [{ plugin: planModeShell, config: { startActive: 'yes' } }];
    await expect(load(bad)).rejects.toThrow('plan-mode#0 (plan-mode)');
    await expect(load(bad)).rejects.toThrow('startActive');
  });

  it('未知欄位讓載入失敗', async () => {
    await expect(load([{ plugin: planModeShell, config: { guidence: '講清楚' } }])).rejects.toThrow(
      /guidence/,
    );
  });
});

describe('manifest', () => {
  it('消費 tools／commands／sessionLookup／approvalChannel，不提供服務；沒有 default 匯出', () => {
    expect(planModeModule.manifest.contract).toBe('v2');
    expect(planModeModule.manifest.consumes).toEqual([
      { token: 'tools', range: '^2.11.0' },
      { token: 'commands', range: '^1.0.0' },
      { token: 'sessionLookup', range: '^1.0.0' },
      { token: 'approvalChannel', range: '^1.0.0' },
    ]);
    expect(planModeModule.manifest.provides).toEqual([]);
    expect('default' in planModeModule).toBe(false);
  });
});

describe('狀態表以 root 日誌為鍵（#2551）', () => {
  /** 一份日誌上的模式：讀日誌上最後一顆 `plan/mode`，沒有就是開著。 */
  const state = createPlanModeState();
  function sessionOn(id: string) {
    const log = new SessionLog(id);
    const session = {
      log,
      active: () =>
        (
          log.events.filter((event) => event.type === 'plan/mode').at(-1)?.data as
            { active?: boolean } | undefined
        )?.active ?? true,
    };
    return { log, session, detach: state.attach(session) };
  }
  const modes = (log: SessionLog): unknown[] =>
    log.events.filter((event) => event.type === 'plan/mode').map((event) => event.data);

  it('兩份日誌互不影響：a 排的待關，交 b 的時候不動，交 a 的時候才寫', () => {
    const a = sessionOn('thread-a');
    const b = sessionOn('thread-b');
    try {
      expect(state.sessionOf(a.log)).toBe(a.session);
      expect(state.sessionOf(b.log)).toBe(b.session);
      state.queueExit(a.session);
      state.settleExit(b.log);
      expect(modes(b.log)).toEqual([]);
      expect(modes(a.log)).toEqual([]);
      state.settleExit(a.log);
      expect(modes(a.log)).toEqual([{ active: false }]);
      // 交過一次就沒了：再交不會多寫。
      state.settleExit(a.log);
      expect(modes(a.log)).toEqual([{ active: false }]);
    } finally {
      a.detach();
      b.detach();
    }
  });

  it('寫 plan/mode 拋錯：錯原樣往外，待關留著，下一次交出、只寫一顆', () => {
    const a = sessionOn('thread-a');
    try {
      const failing = failPlanModeAppendOnce(a.log);
      state.queueExit(a.session);
      expect(() => state.settleExit(a.log)).toThrow(APPEND_FAILURE);
      expect(failing.thrown()).toBe(1);
      expect(modes(a.log)).toEqual([]);
      state.settleExit(a.log);
      expect(modes(a.log)).toEqual([{ active: false }]);
      state.settleExit(a.log);
      expect(modes(a.log)).toEqual([{ active: false }]);
    } finally {
      a.detach();
    }
  });

  it('收掉之後查不到，排著的待關一起丟掉', () => {
    const a = sessionOn('thread-a');
    state.queueExit(a.session);
    a.detach();
    expect(state.sessionOf(a.log)).toBeUndefined();
    state.settleExit(a.log);
    expect(modes(a.log)).toEqual([]);
  });
});

describe('續接回來的提示（`SessionSubject.notify`）', () => {
  /** 掛好計劃模式、接上一份日誌，回這一次交給宿主呈現的話。 */
  async function noticesOn(
    channel: 'human' | 'policy-never',
    log: SessionLog,
    address: SessionAddress = { kind: 'root' },
  ): Promise<string[]> {
    const { registry } = await load([
      createHostServicesPlugin({ channel: { kind: channel } }),
      planPlugin(),
    ]);
    const notices: string[] = [];
    createSessionRunner({
      address,
      log,
      rootLog: log,
      installers: registry.sessions.installers(),
      notify: (message) => notices.push(message),
    });
    return notices;
  }
  const resumed = (active: boolean): SessionLog =>
    new SessionLog('plan', { seed: earlierEvents(active) });

  it('續接、模式開著、沒有人能回答：交一行', async () => {
    expect(await noticesOn('policy-never', resumed(true))).toEqual([RESUMED_PLAN_MODE_NOTICE]);
  });

  it('有人能回答（web）、模式關著、不是續接、子代理那一份：都不交', async () => {
    expect(await noticesOn('human', resumed(true))).toEqual([]);
    expect(await noticesOn('policy-never', resumed(false))).toEqual([]);
    const fresh = new SessionLog('plan');
    fresh.append('plan/mode', { active: true });
    expect(await noticesOn('policy-never', fresh)).toEqual([]);
    expect(
      await noticesOn('policy-never', resumed(true), { kind: 'subagent', runId: 'r1' }),
    ).toEqual([]);
  });
});
