/**
 * fold 規則：把載入完的 registry 折成 `createDeepAgent(...)` 的參數。
 *
 * 對應 [#29](https://github.com/DemianLi/nexus-agent/issues/29) 的「fold 規則」與
 * 「工具呈現順序」驗收。判準是**能不能只靠 fold 的輸入輸出斷言**——規則真的產生
 * 效果（deny 真的擋住檔案、中斷真的停下來）屬各擴充點落地的 phase。
 */

import { describe, expect, it } from 'vitest';
import { ToolMessage } from '@langchain/core/messages';
import type { CreateDeepAgentParams, SubAgent } from 'deepagents';
import { CompositeBackend, GENERAL_PURPOSE_SUBAGENT } from 'deepagents';
import { APPROVAL_GATE_MIDDLEWARE_NAME } from './approval.js';
import { APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME } from './approval-policy-prompt.js';
import { CONTAINMENT_MIDDLEWARE_NAME } from './containment.js';
import { EventBus } from './events.js';
import { TOOL_BARRIER_MIDDLEWARE_NAME } from './tool-barrier.js';
import {
  TOOL_EXECUTE_MIDDLEWARE_NAME,
  TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
  TOOL_PRE_EXECUTE_MIDDLEWARE_NAME,
} from './tool-pipeline.js';
import { SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME } from './search-descriptions.js';
import { READ_CONTINUATION_MIDDLEWARE_NAME } from './read-continuation.js';
import { INVALID_TOOL_ARGS_MIDDLEWARE_NAME } from './invalid-tool-args.js';
import { MAX_TOKENS_MIDDLEWARE_NAME } from './max-tokens.js';
import { OBSERVATION_POLICY_MIDDLEWARE_NAME, observationPolicyPlugin } from './observation.js';
import { OBSERVATION_SECTION_MIDDLEWARE_NAME } from './prompt-sections.js';
import { foldRegistry, ROOT_ONLY_NOTICE, rootOnlyRefusal, TOOL_ORDER_REST } from './fold.js';
import { MODEL_CALL_EVENTS_MIDDLEWARE_NAME } from './model-calls.js';
import {
  MODEL_SELECTION_MIDDLEWARE_NAME,
  ModelSelectionController,
  SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
} from './model-selection.js';
import { REQUEST_SNAPSHOT_MIDDLEWARE_NAME } from './request-snapshot.js';
import { SUBAGENT_DELEGATION_MIDDLEWARE_NAME } from './subagent-delegation.js';
import { SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME } from './subagent-tool-filter.js';
import { STEP_INBOX_MIDDLEWARE_NAME } from './step-inbox.js';
import {
  TURN_CANCEL_MIDDLEWARE_NAME,
  TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
} from './turn-cancel.js';
import { EMPTY_RESPONSE_MIDDLEWARE_NAME } from './empty-response.js';
import { MODEL_USAGE_MIDDLEWARE_NAME, modelUsagePlugin } from './model-usage.js';
import {
  SESSION_CHECKPOINT_MIDDLEWARE_NAME,
  sessionCheckpointPlugin,
} from './session-checkpoint-policy.js';
import {
  DEFAULT_REPEAT_REMINDER,
  REPEAT_REMINDER_MIDDLEWARE_NAME,
  repeatReminderPlugin,
} from './repeat-reminder.js';
import {
  DEFAULT_SUMMARIZATION,
  SUMMARIZATION_MIDDLEWARE_NAME,
  summarizationPlugin,
} from './summarization.js';
import { DEFAULT_TOOL_RESULT_PRUNE, toolResultPrunerPlugin } from './tool-result-pruner.js';
import type { FoldOptions } from './fold.js';
import { createFsService } from './fs-service.js';
import { WORKSPACE_CAPABILITY } from './sandbox.js';
import { createHostServicesPlugin } from './host-services.js';
import { loadPlugins } from './load.js';
import { createRegistry } from './registry.js';
import { fakeBackend, fakeMiddleware, fakePlugin, fakeSubAgent, fakeTool } from './fixtures.js';
import type { PluginEntry } from './plugin.js';
import { toolErrorOf } from './tool-events.js';

/**
 * 摘要那格關掉時的空殼長相：同名、只有一個 `wrapModelCall`（照日誌換上記過的剪法與參數截斷，#1567），沒有 `stateSchema`、
 * 也沒有會變成圖節點的鉤子。真的摘要器鍵比這多，所以拿鍵集合就分得出兩者。
 */
const RECORDED_SHELL_KEYS = ['name', 'wrapModelCall'];
const keysOf = (middleware: unknown): string[] => Object.keys(middleware as object).sort();

/**
 * 樁回的東西：模型看到的字、狀態與碼。**樁是錯誤、不帶碼**（#273）——dsh 沒有 root-only 旗標，
 * 它對同一種情況拋的是一般 `Error`。
 */
function stubAnswer(result: unknown): { text: string; status: unknown; error: unknown } {
  if (!ToolMessage.isInstance(result)) throw new Error(`回的不是一則工具訊息：${String(result)}`);
  return { text: String(result.content), status: result.status, error: toolErrorOf(result) };
}

/**
 * 跑一份清單再折，測試裡唯一的入口——fold 的輸入永遠是載入完的 registry。
 *
 * **預設把摘要器關掉。** fold 現在會替 root 與每個 subagent 打底一份我們配的摘要器
 * （[#142](https://github.com/DemianLi/nexus-agent/issues/142)），而它需要一個
 * default backend。這個檔裡絕大多數測試量的是別的規則、不給 backend，所以在入口統一
 * 宣告「這些測試不關心摘要」比逐條塞一個假 backend 誠實。摘要那一組自己明著打開。
 * 關掉之後 stack 裡仍有一顆同名空殼（#446），所以順序斷言照樣列著
 * `SUMMARIZATION_MIDDLEWARE_NAME`。
 *
 * **「先讀後改」策略也預設關掉，理由跟摘要器同一條**：它需要一個折出來的 backend，
 * 而這個檔絕大多數測試不給。它自己那一組明著打開。
 *
 * **提醒器也一併關掉，理由不同。** 它不需要任何東西就建得起來
 * （[#147](https://github.com/DemianLi/nexus-agent/issues/147)），所以關它不是為了讓
 * 測試跑得起來，而是為了讓**順序斷言只列它真的在量的那幾根**——不然這個檔裡每一條
 * middleware 順序測試都要多背一個跟它無關的名字。提醒那一組自己明著打開。
 */
async function fold(plugins: PluginEntry[], options: FoldOptions = {}) {
  const { registry } = await loadPlugins(plugins);
  return foldRegistry(registry, {
    summarization: false,
    repeatReminder: false,
    observationPolicy: false,
    ...options,
  });
}

/** 基座自己帶進來、不經過 registry 的工具名。`toolOrder` 的檢查需要它們。 */
const gatedTools = ['write_file', 'rm', 'deploy'] as const;

/** 有 checkpointer 的組裝點——核准閘門要問得了人就得有它。 */
const withCheckpointer: FoldOptions = { checkpointer: true, baseToolNames: gatedTools };

/** 折出來那份 middleware 的名字，依順序。 */
function middlewareNames(params: { middleware: unknown[] }): string[] {
  return params.middleware.map((mw) => (mw as { name: string }).name);
}

function toolNames(tools: { name: string }[]): string[] {
  return tools.map((tool) => tool.name);
}

/**
 * 註冊進來的那些 subagent，**不含 fold 自己補的 `general-purpose`**。
 *
 * 那一份只要沒人註冊同名的就永遠在、而且排在最前；這個檔大多數測試量的是「註冊進來的
 * subagent 被折成什麼」。它自己那一組見 `describe('general-purpose 由 fold 註冊')`。
 */
function registered(params: { subagents: SubAgent[] }): SubAgent[] {
  return params.subagents.filter((subagent) => subagent.name !== GENERAL_PURPOSE_SUBAGENT.name);
}

/**
 * 這一疊有沒有「先讀後改」：它住在 `tools/execute` 的內層，名字看不到，所以問行為——對一個沒讀過的檔叫 `edit_file`，
 * 策略在就短路成拒絕，工具本體不跑。
 */
async function observes(stack: readonly unknown[]): Promise<boolean> {
  const execute = stack.find(
    (middleware) => (middleware as { name?: unknown }).name === TOOL_EXECUTE_MIDDLEWARE_NAME,
  ) as
    | { wrapToolCall?: (request: unknown, handler: () => Promise<unknown>) => Promise<unknown> }
    | undefined;
  if (execute?.wrapToolCall === undefined) return false;
  let ran = false;
  await execute.wrapToolCall(
    {
      toolCall: { name: 'edit_file', id: 'probe', args: { file_path: '/never-read.txt' } },
      state: {},
      runtime: {},
    },
    () => {
      ran = true;
      return Promise.resolve(
        new ToolMessage({ content: 'edited', tool_call_id: 'probe', name: 'edit_file' }),
      );
    },
  );
  return !ran;
}

describe('backend 註冊點', () => {
  it('同 routePrefix 的掛載點報錯，訊息指名兩個 plugin 與那個前綴', async () => {
    const plugins = [
      fakePlugin('store', (r) => void r.backend.mount('/memories/', fakeBackend('store'))),
      fakePlugin('disk', (r) => void r.backend.mount('/memories/', fakeBackend('disk'))),
    ];
    await expect(loadPlugins(plugins)).rejects.toThrow(
      /"\/memories\/"[\s\S]*store#0 \(store\)[\s\S]*disk#0 \(disk\)/,
    );
  });

  it('沒有尾斜線的 routePrefix 當場報錯——基座的路由靠字串切割', async () => {
    const plugins = [
      fakePlugin('store', (r) => void r.backend.mount('/memories', fakeBackend('store'))),
    ];
    await expect(loadPlugins(plugins)).rejects.toThrow('"/memories"');
  });

  it('有人掛路由就包成 CompositeBackend，default backend 接住其餘路徑', async () => {
    const store = fakeBackend('store');
    const fallback = fakeBackend('default');
    const params = await fold(
      [fakePlugin('store', (r) => void r.backend.mount('/memories/', store))],
      { defaultBackend: fallback },
    );
    expect(CompositeBackend.isInstance(params.backend)).toBe(true);
    expect((params.backend as CompositeBackend).routePrefixes).toEqual(['/memories/']);
  });

  it('沒人掛路由就不包成 CompositeBackend：交出去的是記錄那一層包著的同一個（#293）', async () => {
    const fallback = fakeBackend('default');
    const params = await fold([fakePlugin('noop', () => {})], { defaultBackend: fallback });
    expect(CompositeBackend.isInstance(params.backend)).toBe(false);
    // 不是同一個參照（多了記錄檔案工具失敗的那一層），但讀到的是組裝點給的那一個。
    expect(params.backend).not.toBe(fallback);
    expect((params.backend as unknown as { nexusFakeBackend: string }).nexusFakeBackend).toBe(
      'default',
    );
  });

  it('掛了路由卻沒給 default backend → 報錯', async () => {
    const plugins = [
      fakePlugin('store', (r) => void r.backend.mount('/memories/', fakeBackend('store'))),
    ];
    await expect(fold(plugins)).rejects.toThrow(/store#0 \(store\)[\s\S]*default backend/);
  });
});

describe('middleware 註冊點', () => {
  it('三個 plugin 各一個 middleware，順序等於清單順序', async () => {
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'))),
      fakePlugin('c', (r) => void r.middleware.use(fakeMiddleware('c'))),
    ]);
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      'b',
      'c',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('prepend: true 插到 registry middleware 的最前，但**圍堵仍在它外面**', async () => {
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
      fakePlugin('c', (r) => void r.middleware.use(fakeMiddleware('c'))),
    ]);
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      'c',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('多個 prepend 之間仍是註冊順序', async () => {
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
      fakePlugin('c', (r) => void r.middleware.use(fakeMiddleware('c'), { prepend: true })),
    ]);
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      'c',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('last: true 排在其餘 plugin middleware 之後、輸出校驗之前，不管註冊得多早', async () => {
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'), { last: true })),
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'))),
      fakePlugin('c', (r) => void r.middleware.use(fakeMiddleware('c'), { prepend: true })),
      fakePlugin('d', (r) => void r.middleware.use(fakeMiddleware('d'), { last: true })),
    ]);
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'c',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'b',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      // 兩顆 last 之間仍是註冊順序。
      'a',
      'd',
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  /**
   * **每個子代理也拿到，同 root 的分區、同一個實例**（[#327](https://github.com/DemianLi/nexus-agent/issues/327)）。
   * 照 dsh：子代理併入父代理同一份組合，同樣的 plugin 物件。
   *
   * 名字全列：只驗「在不在」的話，`prepend` 的排到閘門內側也會綠——而它排在閘門外側是承重的（計劃模式要在
   * 任何會問人的閘門之前擋掉模式外的 `exit_plan_mode`）。**假 middleware 的名字不撞基座**，所以這裡釘不到
   * 「撞名的會被原地取代、位置不再決定層次」那一格；那一格寫在 `foldSubAgents` 的註解裡。
   */
  it('每個子代理也拿到 plugin 的 middleware：同 root 的分區、同一個實例', async () => {
    const early = fakeMiddleware('early');
    const late = fakeMiddleware('late');
    const own = fakeMiddleware('subagent-own');
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(late)),
      fakePlugin('b', (r) => void r.middleware.use(early, { prepend: true })),
      fakePlugin('team', (r) => {
        r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
      }),
    ]);
    // 註冊的那一個，外加 fold 補的 `general-purpose`——兩個都要有。
    expect(params.subagents).toHaveLength(2);
    for (const subagent of params.subagents) {
      const list = subagent.middleware ?? [];
      const names = list.map((mw) => (mw as unknown as { name: string }).name);
      expect(names).toEqual([
        TOOL_BARRIER_MIDDLEWARE_NAME,
        CONTAINMENT_MIDDLEWARE_NAME,
        TURN_CANCEL_MIDDLEWARE_NAME,
        'early',
        APPROVAL_GATE_MIDDLEWARE_NAME,
        SUMMARIZATION_MIDDLEWARE_NAME,
        SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
        MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
        EMPTY_RESPONSE_MIDDLEWARE_NAME,
        MODEL_USAGE_MIDDLEWARE_NAME,
        SESSION_CHECKPOINT_MIDDLEWARE_NAME,
        'late',
        APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
        // plugin 打底、子代理自帶的在內側。
        ...(subagent.name === 'releaser' ? ['subagent-own'] : []),
        TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
        INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
        TOOL_EXECUTE_MIDDLEWARE_NAME,
        MAX_TOKENS_MIDDLEWARE_NAME,
        REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
        TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
      ]);
      expect(list[names.indexOf('early')]).toBe(early);
      expect(list[names.indexOf('late')]).toBe(late);
    }
    expect(params.middleware).toContain(early);
    expect(params.middleware).toContain(late);
  });

  /**
   * **例外：名字撞上摘要器的那一顆只到 root**（#327）。它是一份實例，認不出身分的呼叫用實例自己的會話名，
   * 攤過去會蓋掉 fold 替子代理各建的那份，root 與子代理的那種呼叫混進同一個檔。行為面的證據在 `harness/apps/harness/src/summarization.test.ts`
   * 的「註冊點只蓋到 root」。
   */
  it('名字撞上摘要器的 plugin middleware 只到 root，不攤進子代理', async () => {
    const replacement = fakeMiddleware(SUMMARIZATION_MIDDLEWARE_NAME);
    const other = fakeMiddleware('other');
    const params = await fold([
      fakePlugin('sum', (r) => void r.middleware.use(replacement)),
      fakePlugin('other', (r) => void r.middleware.use(other)),
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('releaser'))),
    ]);
    expect(params.middleware).toContain(replacement);
    expect(params.subagents).toHaveLength(2);
    for (const subagent of params.subagents) {
      expect(subagent.middleware).not.toContain(replacement);
      // 對照：同一份清單裡別的 plugin middleware 照樣攤過去——擋的是那一個名字，不是整批。
      expect(subagent.middleware).toContain(other);
    }
  });
});

describe('圍堵打底', () => {
  /**
   * **這一組是 [#159](https://github.com/DemianLi/nexus-agent/issues/159) 的核心。**
   *
   * 承重的那格是「**清單裡一個 plugin 都沒有**」——圍堵由 fold 自己建，不經過 registry，
   * 所以「有沒有它」不再是清單怎麼寫的事。任何一條「掛了 `createValidationPlugin()`
   * 然後觀察到圍堵」的測試都證不到這件事：那在搬家之前的樹上就會過。
   */
  it('**清單全空也有圍堵，而且在第 0 格**', async () => {
    const params = await fold([]);
    // 屏障（#711 第 2 步）在圍堵外面一格，是唯一排在它前面的：等待中的呼叫通過屏障前不能被圍堵記一顆 `tool/call`。
    expect(middlewareNames(params).slice(0, 2)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
    ]);
  });

  it('**連 prepend 的 registry middleware 都在它裡面**——射程要蓋過每一個', async () => {
    const params = await fold([
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
    ]);
    expect(middlewareNames(params).indexOf(CONTAINMENT_MIDDLEWARE_NAME)).toBe(1);
    // 中止外層那顆緊貼圍堵（#276），所以 prepend 的那一顆落在第 3 格，仍在圍堵裡面。
    expect(middlewareNames(params).indexOf(TURN_CANCEL_MIDDLEWARE_NAME)).toBe(2);
    expect(middlewareNames(params).indexOf('b')).toBe(3);
  });

  it('**每個 subagent 也有，而且同樣在第 0 格**——不注就是漏掉半棵樹', async () => {
    const own = fakeMiddleware('subagent-own');
    const params = await fold([
      fakePlugin('team', (r) => {
        r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
        r.subagents.register(fakeSubAgent('researcher'));
      }),
    ]);
    for (const subagent of params.subagents) {
      const names = (subagent.middleware ?? []).map(
        (mw) => (mw as unknown as { name: string }).name,
      );
      expect(names.slice(0, 2)).toEqual([
        TOOL_BARRIER_MIDDLEWARE_NAME,
        CONTAINMENT_MIDDLEWARE_NAME,
      ]);
    }
    // 兩個註冊的，外加 fold 補的 `general-purpose`——它也在上面那個迴圈裡。
    expect(registered(params)).toHaveLength(2);
    expect(params.subagents).toHaveLength(3);
  });

  it('root 與每個 subagent 共用同一份實例——它無狀態，逐個建只是多做工', async () => {
    const params = await fold([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('releaser'))),
    ]);
    const rootOne = params.middleware[1];
    const subOne = (registered(params)[0]?.middleware ?? [])[1];
    expect(subOne).toBe(rootOne);
  });
});

describe('工具事件的三顆生產者（#1248）', () => {
  const names = (list: readonly unknown[]): string[] =>
    list.map((mw) => (mw as { name: string }).name);

  it('給了 events 才掛 pre：pre 緊貼閘門外側、post 在 invalidToolArgs 外側、execute 在 invalidToolArgs 內側', async () => {
    const params = await fold(
      [fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a')))],
      { events: new EventBus() },
    );
    const list = names(params.middleware);
    const at = (name: string): number => list.indexOf(name);
    // pre：緊貼閘門外側（相鄰、在前）。
    expect(at(TOOL_PRE_EXECUTE_MIDDLEWARE_NAME)).toBe(at(APPROVAL_GATE_MIDDLEWARE_NAME) - 1);
    // post：plugin middleware 的內側、解不開參數那顆的外側。
    expect(at(TOOL_POST_EXECUTE_MIDDLEWARE_NAME)).toBeGreaterThan(at('a'));
    expect(at(TOOL_POST_EXECUTE_MIDDLEWARE_NAME)).toBeLessThan(
      at(INVALID_TOOL_ARGS_MIDDLEWARE_NAME),
    );
    // execute：解不開參數那顆的內側，緊貼。
    expect(at(TOOL_EXECUTE_MIDDLEWARE_NAME)).toBe(at(INVALID_TOOL_ARGS_MIDDLEWARE_NAME) + 1);
  });

  it('沒給 events：pre 不掛；execute 與 post 照樣掛', async () => {
    const params = await fold([]);
    expect(names(params.middleware)).not.toContain(TOOL_PRE_EXECUTE_MIDDLEWARE_NAME);
    expect(names(params.middleware)).toContain(TOOL_POST_EXECUTE_MIDDLEWARE_NAME);
    expect(names(params.middleware)).toContain(TOOL_EXECUTE_MIDDLEWARE_NAME);
    // 耐久檢查點關掉也在：輸出校驗與撞限替換是 execute 的內層 core 監聽者。
    const bare = await fold([{ plugin: sessionCheckpointPlugin, disabled: true }]);
    expect(names(bare.middleware)).toContain(TOOL_EXECUTE_MIDDLEWARE_NAME);
  });

  it('每個子代理也有：pre 與 post 與 root 共用同一份實例，execute 逐個建（pre 在有基座工具被遮時另一份，見 subagent-tool-filter.test.ts）', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('releaser')))],
      { events: new EventBus() },
    );
    const find = (list: readonly unknown[], name: string): unknown =>
      list.find((mw) => (mw as { name: string }).name === name);
    for (const subagent of params.subagents) {
      const list = subagent.middleware ?? [];
      for (const name of [TOOL_PRE_EXECUTE_MIDDLEWARE_NAME, TOOL_POST_EXECUTE_MIDDLEWARE_NAME]) {
        expect(find(list, name)).toBeDefined();
        expect(find(list, name)).toBe(find(params.middleware, name));
      }
      // execute 帶先讀後改的觀測紀錄（closure 裡），所以逐個 agent 各一份。
      expect(find(list, TOOL_EXECUTE_MIDDLEWARE_NAME)).toBeDefined();
      expect(find(list, TOOL_EXECUTE_MIDDLEWARE_NAME)).not.toBe(
        find(params.middleware, TOOL_EXECUTE_MIDDLEWARE_NAME),
      );
    }
  });
});

describe('「先讀後改」策略打底', () => {
  /** 這一組明著打開它——這個檔的入口預設關著，理由見 {@link fold} 的檔頭。 */
  const on: FoldOptions = { observationPolicy: true, defaultBackend: fakeBackend('default') };

  it('策略不佔 stack 的一格，規則那一段排在閘門之後', async () => {
    const params = await fold(
      [
        fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
        fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
      ],
      on,
    );
    // 策略是 `tools/execute` 內層的監聽者，在閘門與每一個 plugin middleware 的內側：核准卡先出，
    // plugin middleware 叫 handler 往內交時一定經過 `tools/execute`。
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      // 規則那兩句是段，接在它自己那一格（#2414）；策略本身是 `tools/execute` 內層的監聽者。
      OBSERVATION_SECTION_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      // 有 backend 就有：讀檔結果最後補上讀到哪（#594）。
      READ_CONTINUATION_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('每個 subagent 也拿到，而且排在它自帶的 middleware 之前', async () => {
    const own = fakeMiddleware('subagent-own');
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
        }),
      ],
      on,
    );
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    expect(names).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      // 規則那兩句是段，接在它自己那一格（#2414）；策略本身是 `tools/execute` 內層的監聽者。
      OBSERVATION_SECTION_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      'subagent-own',
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      READ_CONTINUATION_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  /**
   * **各建一份，跟圍堵相反，而且那是承重的。**
   *
   * 觀測紀錄在 closure 裡：共用一份等於 root 讀過的檔每個 subagent 都可以直接改，
   * 那正好把這件事要擋的東西放掉。dsh 那側 owner 是 `agent.session`、child agent 各自
   * 一份，所以這不是我們的發明。行為面的證據在 `harness/apps/harness/src/observation.test.ts`。
   */
  it('**root 與每個 subagent 各一份實例，不共用**', async () => {
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register(fakeSubAgent('one'));
          r.subagents.register(fakeSubAgent('two'));
        }),
      ],
      on,
    );
    // 策略住在 `tools/execute` 裡，那一顆逐個 agent 各建一份。
    const pick = (list: readonly unknown[]) =>
      list.find((mw) => (mw as { name: string }).name === TOOL_EXECUTE_MIDDLEWARE_NAME);
    const rootOne = pick(params.middleware);
    const first = pick(registered(params)[0]?.middleware ?? []);
    const second = pick(registered(params)[1]?.middleware ?? []);

    expect(await observes(params.middleware)).toBe(true);
    expect(await observes(registered(params)[0]?.middleware ?? [])).toBe(true);
    expect(rootOne).toBeDefined();
    expect(first).toBeDefined();
    expect(first).not.toBe(rootOne);
    expect(second).not.toBe(first);
    // 對照：圍堵是共用的，兩條放在一起才看得出這是選的、不是漏的。
    expect(registered(params)[0]?.middleware?.[1]).toBe(params.middleware[1]);
  });

  it('明著關掉就一份都不建，root 與 subagent 都沒有', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one')))],
      { ...on, observationPolicy: false },
    );
    expect(await observes(params.middleware)).toBe(false);
    expect(await observes(registered(params)[0]?.middleware ?? [])).toBe(false);
  });

  it('**一個 backend 都沒有又沒關掉 → 拋**，不是靜默跳過', async () => {
    // 靜默跳過會長得跟「一切正常」一模一樣：策略照掛、照過、只是永遠不擋。
    // 同 {@link foldSummarizer} 那條軸線。
    await expect(fold([], { observationPolicy: true })).rejects.toThrow('先讀後改');
  });

  it('有人掛路由時拿的是折出來的那個，不是兜底那個', async () => {
    // 版本 token 必須從工具實際讀寫的那一個取。這一條只釘「折得出來、不當場炸」——
    // 拿錯哪一個的行為證據在 `harness/apps/harness/src/observation.test.ts`。
    const params = await fold(
      [fakePlugin('r', (r) => void r.backend.mount('/data/', fakeBackend('routed')))],
      on,
    );
    expect(await observes(params.middleware)).toBe(true);
    expect(params.backend).toBeInstanceOf(CompositeBackend);
  });
});

describe('中止這一輪打底（#276）', () => {
  /**
   * **兩顆的位置是承重的，而且方向相反**，理由在 `turn-cancel.ts` 的「為什麼是兩顆」：
   * 外層那顆要在圍堵裡面（換過的結果圍堵才記得到碼）、在起訖紀錄器外面（中止之後被擋下的那次
   * 呼叫不算一步）；內層那顆要在最後（綁上去的 `RunnableBinding` 只給它裡面的看到）。
   * 上面每一條期望清單都跟著改了，這一組把理由講出來、並補上「清單全空」這一格。
   */
  it('清單全空也有：外層緊貼圍堵、在起訖紀錄器外面，內層在最後', async () => {
    const names = middlewareNames(await fold([]));
    expect(names.indexOf(TURN_CANCEL_MIDDLEWARE_NAME)).toBe(2);
    expect(names.indexOf(TURN_CANCEL_MIDDLEWARE_NAME)).toBeLessThan(
      names.indexOf(MODEL_CALL_EVENTS_MIDDLEWARE_NAME),
    );
    expect(names.at(-1)).toBe(TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME);
  });

  it('每個 subagent 也有、排法同 root，而且跟 root 共用同一份實例', async () => {
    const own = fakeMiddleware('subagent-own');
    const params = await fold([
      fakePlugin('team', (r) => {
        r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
      }),
    ]);
    const sub = registered(params)[0]?.middleware ?? [];
    const names = sub.map((mw) => (mw as unknown as { name: string }).name);
    expect(names[2]).toBe(TURN_CANCEL_MIDDLEWARE_NAME);
    // 內層那顆排在 subagent 自帶的那些後面：它自帶的 middleware 讀到的也是原本的模型。
    expect(names.at(-1)).toBe(TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME);
    expect(names.indexOf('subagent-own')).toBeLessThan(names.length - 1);
    // 無狀態、一份走遍：訊號每次從那一次呼叫的 `configurable` 現讀。
    expect(sub[1]).toBe(params.middleware[1]);
    expect(sub.at(-1)).toBe(params.middleware.at(-1));
  });
});

describe('permissions 註冊點', () => {
  it('兩個 plugin 各一條 deny → 取聯集，順序等於註冊順序', async () => {
    const params = await fold([
      fakePlugin('secrets', (r) => void r.permissions.deny(['/.env*'])),
      fakePlugin('keys', (r) => void r.permissions.deny(['/keys/**'])),
    ]);
    expect(params.permissions).toEqual([
      { operations: ['read', 'write'], paths: ['/.env*'], mode: 'deny' },
      { operations: ['read', 'write'], paths: ['/keys/**'], mode: 'deny' },
    ]);
  });

  it('except 寫成排在自己那條 deny 前面的 allow——基座是先命中者決定', async () => {
    const params = await fold([
      fakePlugin(
        'secrets',
        (r) =>
          void r.permissions.deny(['/secrets/**'], {
            except: ['/secrets/public/**'],
          }),
      ),
    ]);
    expect(params.permissions).toEqual([
      { operations: ['read', 'write'], paths: ['/secrets/public/**'], mode: 'allow' },
      { operations: ['read', 'write'], paths: ['/secrets/**'], mode: 'deny' },
    ]);
  });

  it('靠後的 plugin 的 except 挖不開靠前的 plugin 的 deny', async () => {
    const params = await fold([
      fakePlugin('strict', (r) => void r.permissions.deny(['/secrets/**'])),
      fakePlugin(
        'loose',
        (r) =>
          void r.permissions.deny(['/tmp/**'], {
            except: ['/secrets/leak'],
          }),
      ),
    ]);
    const modes = (params.permissions ?? []).map((rule) => [rule.mode, rule.paths[0]]);
    expect(modes).toEqual([
      ['deny', '/secrets/**'],
      ['allow', '/secrets/leak'],
      ['deny', '/tmp/**'],
    ]);
  });

  it('反過來不成立：靠前的 plugin 的 except 贏過靠後的 plugin 的 deny', async () => {
    const params = await fold([
      fakePlugin('loose', (r) => void r.permissions.deny(['/tmp/**'], { except: ['/tmp/ok'] })),
      fakePlugin('strict', (r) => void r.permissions.deny(['/tmp/ok'])),
    ]);
    // 先命中者決定，而排第一的是 loose 那條 allow——`except` 的射程是整份表往後全部。
    // glob 的差集算不出來，這裡釘住的是實際行為，不是我們希望的行為。
    expect((params.permissions ?? []).map((rule) => [rule.mode, rule.paths[0]])).toEqual([
      ['allow', '/tmp/ok'],
      ['deny', '/tmp/**'],
      ['deny', '/tmp/ok'],
    ]);
  });

  it('全域 deny 主動併進每個 subagent——基座對 subagent 的 permissions 是整組替換', async () => {
    const params = await fold([
      fakePlugin('secrets', (r) => void r.permissions.deny(['/.env*'])),
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent('researcher'));
        r.subagents.register(fakeSubAgent('writer'));
      }),
    ]);
    for (const subagent of params.subagents) {
      expect(subagent.permissions).toEqual([
        { operations: ['read', 'write'], paths: ['/.env*'], mode: 'deny' },
      ]);
    }
  });

  it('subagent 自帶的規則接在全域之後——全域先命中，subagent 只能多要求', async () => {
    const own: SubAgent = {
      ...fakeSubAgent('researcher'),
      permissions: [{ operations: ['write'], paths: ['/notes/**'], mode: 'deny' }],
    };
    const params = await fold([
      fakePlugin('secrets', (r) => void r.permissions.deny(['/.env*'])),
      fakePlugin('team', (r) => void r.subagents.register(own)),
    ]);
    expect(registered(params)[0]?.permissions).toEqual([
      { operations: ['read', 'write'], paths: ['/.env*'], mode: 'deny' },
      { operations: ['write'], paths: ['/notes/**'], mode: 'deny' },
    ]);
  });

  it('沒有任何 deny 時不放空陣列——空陣列與缺席在基座那裡不同義', async () => {
    const params = await fold([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    expect(params.permissions).toBeUndefined();
    expect(registered(params)[0]?.permissions).toBeUndefined();
  });
});

describe('approvals 註冊點', () => {
  it('沒有人掛 listener 也照樣折出一個閘門——它只是每次都放行', async () => {
    // **這一條擋的是「沒人用就不掛」那個省法**。閘門不在的話，`approvals.gate()` 從
    // 「一定跑得到」變成「有人先註冊過才跑得到」，而 plugin 的載入順序不是誰能保證的。
    const params = await fold([fakePlugin('noop', () => {})]);
    expect(middlewareNames(params)).toContain(APPROVAL_GATE_MIDDLEWARE_NAME);
  });

  it('閘門排在 prepend 之後、其餘之前', async () => {
    const params = await fold([
      fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
      fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
    ]);
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('每個 subagent 也拿到閘門，而且排在它自帶的 middleware 之前', async () => {
    // 基座的 subagent 不繼承 root 的 middleware 參數（`SubAgentBase.middleware` 是
    // 「append after default_middleware」），不注就是默默地失去核准。
    const own = fakeMiddleware('subagent-own');
    const params = await fold([
      fakePlugin('team', (r) => {
        r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
      }),
    ]);
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    expect(names).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      'subagent-own',
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('沒自帶 middleware 的 subagent 也拿得到', async () => {
    const params = await fold([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    expect(names).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('**`interruptOn` 不再出現在折出來的參數上**——機制換了，欄位跟著走', async () => {
    // 只留型別層的斷言會漏掉「執行期還是塞了一個進去」。這一條是值的。
    const params = await fold(
      [fakePlugin('ops', (r) => void r.approvals.gate(() => ({ kind: 'ask' })))],
      withCheckpointer,
    );
    expect(params).not.toHaveProperty('interruptOn');
    expect(params.subagents.every((sub) => !('interruptOn' in sub))).toBe(true);
  });

  it('關掉核准也**折得出來**——舊版在這裡是直接拋', async () => {
    // #111 的 (c)：任何 bundle 了 approval-gated 工具的 plugin，過去在批次／CI 模式下
    // 會變成載不起來。這一條就是那個回歸的絆索。
    const params = await fold(
      [fakePlugin('ops', (r) => void r.approvals.gate(() => ({ kind: 'ask' })))],
      { approvals: { enabled: false } },
    );
    expect(middlewareNames(params)).toContain(APPROVAL_GATE_MIDDLEWARE_NAME);
  });

  it('沒有 checkpointer 也折得出來——同樣不再是建構期的錯誤', async () => {
    const params = await fold([
      fakePlugin('ops', (r) => void r.approvals.gate(() => ({ kind: 'ask' }))),
    ]);
    expect(middlewareNames(params)).toContain(APPROVAL_GATE_MIDDLEWARE_NAME);
  });
});

describe('fork 標記的去向', () => {
  /**
   * **型別是這條路上唯一的守衛，`foldSubAgents` 不補第二道。**
   *
   * `registry.subagents.register()` 收 `SubAgent`，而 `SubAgent.mode` 被窄成 `'handoff'`
   * 字面量，所以 `ForkedSubAgent` 寫不進來——那條**釘欄位**的絆索在 `registry.test.ts`。
   * **但那全部是 `tsc` 的事**：`foldSubAgents` 是 `{ ...spec }` 展開，它不剝也不擋 `mode`，
   * 所以一個 `as` cast（或一個被放寬的變數）就能讓 `mode: 'fork'` 一路走到
   * `createDeepAgent`——而基座的 `isForkedSubAgent()` 認的正是這個**存在的標記**
   * （`'mode' in value && value.mode === 'fork'`），那個 subagent 於是繼承父代理的整段對話。
   *
   * **這條釘的是現況本身，不是一個守衛**：帶著就帶著。它的用處有兩個——哪天有人在組裝期
   * 加了剝除或拒絕，這裡會紅，而那是一個該被看見的行為改變；哪天型別那條窄失效了，這裡
   * 說明失效之後會發生什麼。
   *
   * 今天這條路上**零佔用者**：扣掉測試與 fixture 之後沒有任何生產 plugin 註冊 subagent。
   */
  it('被 cast 進來的 fork 標記，fold 原樣帶到基座——擋的是型別，不是組裝', async () => {
    const forked = { name: 'forked', description: '繼承父代理的對話', mode: 'fork' };
    const params = await fold([
      fakePlugin('team', (r) => void r.subagents.register(forked as unknown as SubAgent)),
    ]);
    expect(registered(params)).toHaveLength(1);
    expect((registered(params)[0] as { mode?: string }).mode).toBe('fork');
  });
});

describe('每個 subagent 的有效工具集合', () => {
  it('全域 tool 出現在每個 subagent 的集合裡', async () => {
    const params = await fold([
      fakePlugin('search', (r) => void r.tools.register(fakeTool('search'))),
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent('researcher'));
        r.subagents.register(fakeSubAgent('writer'));
      }),
    ]);
    for (const subagent of params.subagents) {
      expect(toolNames(subagent.tools ?? [])).toEqual(['search']);
    }
  });

  it('subagent 自己註冊的同名 tool 遮蔽掉全域的那個', async () => {
    const globalSearch = fakeTool('search');
    const scopedSearch = fakeTool('search');
    const params = await fold([
      fakePlugin('base', (r) => void r.tools.register(globalSearch)),
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent('researcher'));
        r.subagents.register(fakeSubAgent('writer'));
        r.tools.register(scopedSearch, { scope: 'researcher' });
      }),
    ]);
    const researcher = params.subagents.find((s) => s.name === 'researcher');
    const writer = params.subagents.find((s) => s.name === 'writer');
    expect(researcher?.tools).toEqual([scopedSearch]);
    expect(writer?.tools).toEqual([globalSearch]);
    // 全域那一層看到的仍然是自己那個。
    expect(params.tools).toEqual([globalSearch]);
  });

  it('subagent 定義自帶的 tools 不會被抹掉，且遮蔽全域同名', async () => {
    const globalSearch = fakeTool('search');
    const ownSearch = fakeTool('search');
    const own: SubAgent = { ...fakeSubAgent('researcher'), tools: [ownSearch] };
    const params = await fold([
      fakePlugin('base', (r) => void r.tools.register(globalSearch)),
      fakePlugin('team', (r) => void r.subagents.register(own)),
    ]);
    expect(registered(params)[0]?.tools).toEqual([ownSearch]);
  });

  it('往不存在的 subagent 加工具 → 報錯，訊息指名那個名字與是誰加的', async () => {
    const plugins = [
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
      fakePlugin(
        'typo',
        (r) => void r.tools.register(fakeTool('search'), { scope: 'reasearcher' }),
      ),
    ];
    await expect(fold(plugins)).rejects.toThrow(/"reasearcher"[\s\S]*typo#0 \(typo\)/);
  });
});

describe('root-only 的工具', () => {
  it('subagent 拿到的是同名的拒絕樁，root 拿到的還是原件', async () => {
    const goal = fakeTool('goal');
    const params = await fold([
      fakePlugin('goal', (r) => void r.tools.register(goal, { rootOnly: true })),
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    const stub = registered(params)[0]?.tools?.[0];

    // 名字不變——變了模型會以為工具不見了，那是另一種失敗。
    expect(stub?.name).toBe('goal');
    expect(stub).not.toBe(goal);
    // 描述帶著那句話：模型看得到的只有描述，不寫在那裡它每一輪都會再叫一次。
    expect(stub?.description).toContain(ROOT_ONLY_NOTICE);
    expect(stubAnswer(await stub?.invoke({}))).toEqual({
      text: `Error: ${rootOnlyRefusal('goal', 'researcher')}`,
      status: 'error',
      error: undefined,
    });
    // root 那一份沒有被動到。
    expect(params.tools).toEqual([goal]);
  });

  it('明著往那個 subagent 註冊的同名工具贏過樁', async () => {
    const globalGoal = fakeTool('goal');
    const scopedGoal = fakeTool('goal');
    const params = await fold([
      fakePlugin('goal', (r) => void r.tools.register(globalGoal, { rootOnly: true })),
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent('researcher'));
        r.tools.register(scopedGoal, { scope: 'researcher' });
      }),
    ]);
    // 「這個 subagent 有它自己的版本」跟「這個工具不給 subagent」不是同一件事。
    expect(registered(params)[0]?.tools).toEqual([scopedGoal]);
  });

  /**
   * **這一條是這組裡唯一會紅的那條。**
   *
   * `load.ts` 照清單順序跑 `apply`，而且沒有 post-apply 的鉤子——宣告 rootOnly 的
   * plugin 排在註冊 subagent 的 plugin 前面時，它 apply 當下**根本看不到**那個
   * subagent。替換之所以還成立，是因為它做在 fold 而不是做在 `apply`。哪天有人把
   * 它挪回註冊期，只有這一條會紅。
   */
  it('宣告 rootOnly 的 plugin 排在註冊 subagent 的 plugin 之前也照樣替換', async () => {
    const goal = fakeTool('goal');
    const params = await fold([
      fakePlugin('goal', (r) => void r.tools.register(goal, { rootOnly: true })),
      fakePlugin('team-a', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
      fakePlugin('team-b', (r) => void r.subagents.register(fakeSubAgent('writer'))),
    ]);
    for (const subagent of params.subagents) {
      expect(subagent.tools?.[0]).not.toBe(goal);
      expect(stubAnswer(await subagent.tools?.[0]?.invoke({}))).toMatchObject({
        text: `Error: ${rootOnlyRefusal('goal', subagent.name)}`,
      });
    }
  });

  /**
   * 問答那顆的形狀（#324）：句與碼照 dsh 的 `DELEGATED_CALLER` 帶。上面那幾條釘預設句、不帶碼，goal 三顆走那條。
   */
  it('註冊時帶了自己的拒絕句與碼：樁回那一句、帶那個碼，描述照樣接那句話', async () => {
    const ask = fakeTool('ask');
    const error = { name: 'UserQuestionError', code: 'DELEGATED_CALLER' };
    const params = await fold([
      fakePlugin(
        'ask',
        (r) => void r.tools.register(ask, { rootOnly: { message: '問不到人。', error } }),
      ),
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    const stub = registered(params)[0]?.tools?.[0];

    expect(stub?.name).toBe('ask');
    expect(stub?.description).toContain(ROOT_ONLY_NOTICE);
    expect(stubAnswer(await stub?.invoke({}))).toEqual({
      text: 'Error: 問不到人。',
      status: 'error',
      error,
    });
    expect(params.tools).toEqual([ask]);
  });

  it('沒宣告 rootOnly 的工具照舊原件進每一個 subagent', async () => {
    const search = fakeTool('search');
    const params = await fold([
      fakePlugin('search', (r) => void r.tools.register(search)),
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    expect(registered(params)[0]?.tools).toEqual([search]);
  });
});

describe('general-purpose 由 fold 註冊', () => {
  /**
   * **這一組量的是「沒有人註冊」那一格。** 基座只在 `subagents` 裡沒有叫 `general-purpose` 的
   * 東西時才自己補一個，而它補的那份拿不到我們的 stack（見 `fold.ts` 的
   * {@link foldGeneralPurpose}）。所以 fold 自己補，基座就不補了。
   */
  const GP = GENERAL_PURPOSE_SUBAGENT.name;

  function subagentMiddlewareNames(subagent: SubAgent | undefined): string[] {
    return (subagent?.middleware ?? []).map((mw) => (mw as unknown as { name: string }).name);
  }

  it('清單全空也有一個，名字、描述、提示詞照抄基座那份', async () => {
    const params = await fold([]);
    expect(params.subagents.map((subagent) => subagent.name)).toEqual([GP]);
    const [gp] = params.subagents;
    expect(gp?.description).toBe(GENERAL_PURPOSE_SUBAGENT.description);
    expect(gp?.systemPrompt).toBe(GENERAL_PURPOSE_SUBAGENT.systemPrompt);
  });

  it('**stack 跟註冊進來的 subagent 逐顆相同**——圍堵在第 0 格，閘門在裡面', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher')))],
      {
        summarization: undefined,
        repeatReminder: undefined,
        defaultBackend: fakeBackend('default'),
      },
    );
    const gp = params.subagents.find((subagent) => subagent.name === GP);
    const researcher = params.subagents.find((subagent) => subagent.name === 'researcher');
    const names = subagentMiddlewareNames(gp);
    expect(names).toEqual(subagentMiddlewareNames(researcher));
    expect(names.slice(0, 2)).toEqual([TOOL_BARRIER_MIDDLEWARE_NAME, CONTAINMENT_MIDDLEWARE_NAME]);
    expect(names).toContain(APPROVAL_GATE_MIDDLEWARE_NAME);
    expect(names).toContain(MODEL_USAGE_MIDDLEWARE_NAME);
    expect(names).toContain(SUMMARIZATION_MIDDLEWARE_NAME);
  });

  it('排在已註冊的那些前面——同基座 `unshift` 的位置，`task` 描述的順序不變', async () => {
    const params = await fold([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    expect(params.subagents.map((subagent) => subagent.name)).toEqual([GP, 'researcher']);
  });

  it('有 plugin 註冊了同名的就不再補——明著換掉基座那份是那個 plugin 的事', async () => {
    const own: SubAgent = { ...fakeSubAgent(GP), description: '自己的。' };
    const params = await fold([fakePlugin('team', (r) => void r.subagents.register(own))]);
    expect(params.subagents.map((subagent) => subagent.description)).toEqual(['自己的。']);
  });

  it('往 `general-purpose` 這個層加工具照樣擋——fold 補的那份不在 registry 裡', async () => {
    const plugins = [
      fakePlugin('extra', (r) => void r.tools.register(fakeTool('search'), { scope: GP })),
    ];
    await expect(fold(plugins)).rejects.toThrow(/"general-purpose"[\s\S]*extra#0 \(extra\)/);
  });

  it('自己註冊了同名的，那個層就合法，工具進的是那一份', async () => {
    const search = fakeTool('search');
    const params = await fold([
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent(GP));
        r.tools.register(search, { scope: GP });
      }),
    ]);
    const [gp] = params.subagents;
    expect(params.subagents).toHaveLength(1);
    expect(gp?.tools).toEqual([search]);
  });

  it('root 的 skills 跟著它，不跟著自訂的 subagent——照基座那份的繼承規則', async () => {
    const params = await fold([
      fakePlugin('skills', (r) => void r.skills.addSource('/skills/')),
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('researcher'))),
    ]);
    const gp = params.subagents.find((subagent) => subagent.name === GP);
    const researcher = params.subagents.find((subagent) => subagent.name === 'researcher');
    expect(gp?.skills).toEqual(['/skills/']);
    expect(researcher?.skills).toBeUndefined();
  });

  it('沒有 skills 時不放空陣列', async () => {
    const params = await fold([]);
    const [gp] = params.subagents;
    expect(gp).not.toHaveProperty('skills');
  });

  it('root-only 的工具在它裡面也是拒絕樁——基座那份拿的是原件', async () => {
    const goal = fakeTool('goal');
    const params = await fold([
      fakePlugin('goal', (r) => void r.tools.register(goal, { rootOnly: true })),
    ]);
    const [gp] = params.subagents;
    const stub = gp?.tools?.[0];
    expect(stub?.name).toBe('goal');
    expect(stub).not.toBe(goal);
    expect(stubAnswer(await stub?.invoke({}))).toMatchObject({
      text: `Error: ${rootOnlyRefusal('goal', GP)}`,
    });
  });
});

describe('工具呈現順序', () => {
  const alphabet = fakePlugin('alphabet', (r) => {
    r.tools.register(fakeTool('write_file'));
    r.tools.register(fakeTool('ls'));
    r.tools.register(fakeTool('search'));
  });

  it('沒給清單就是字典序，不是註冊順序', async () => {
    const params = await fold([alphabet]);
    expect(toolNames(params.tools)).toEqual(['ls', 'search', 'write_file']);
  });

  it('列到的站在被列的位置，未列出者依字典序落在 rest 那一格', async () => {
    const params = await fold([alphabet], { toolOrder: ['write_file', TOOL_ORDER_REST] });
    expect(toolNames(params.tools)).toEqual(['write_file', 'ls', 'search']);
  });

  it('rest 那一格可以在中間', async () => {
    const params = await fold([alphabet], {
      toolOrder: ['write_file', TOOL_ORDER_REST, 'search'],
    });
    expect(toolNames(params.tools)).toEqual(['write_file', 'ls', 'search']);
  });

  it('同一份順序也套用在每個 subagent 的集合上', async () => {
    const params = await fold(
      [
        alphabet,
        fakePlugin('team', (r) => {
          r.subagents.register(fakeSubAgent('researcher'));
          r.tools.register(fakeTool('grep'), { scope: 'researcher' });
        }),
      ],
      { toolOrder: ['write_file', TOOL_ORDER_REST] },
    );
    expect(toolNames(registered(params)[0]?.tools ?? [])).toEqual([
      'write_file',
      'grep',
      'ls',
      'search',
    ]);
  });

  it('rest entry 缺席 → 報錯', async () => {
    await expect(fold([alphabet], { toolOrder: ['write_file', 'ls', 'search'] })).rejects.toThrow(
      TOOL_ORDER_REST,
    );
  });

  it('rest entry 超過一個 → 報錯', async () => {
    await expect(
      fold([alphabet], { toolOrder: [TOOL_ORDER_REST, 'ls', TOOL_ORDER_REST] }),
    ).rejects.toThrow(/超過一次/);
  });

  it('清單裡有重複的工具名 → 報錯', async () => {
    await expect(fold([alphabet], { toolOrder: ['ls', 'ls', TOOL_ORDER_REST] })).rejects.toThrow(
      /"ls"[\s\S]*超過一次/,
    );
  });

  it('列了沒人註冊的工具 → 報錯，訊息列出目前有哪些', async () => {
    await expect(fold([alphabet], { toolOrder: ['nonexistent', TOOL_ORDER_REST] })).rejects.toThrow(
      /"nonexistent"[\s\S]*ls、search、write_file/,
    );
  });

  it('只註冊在某個 subagent 層的工具算「有註冊」，列得進清單', async () => {
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register(fakeSubAgent('researcher'));
          r.tools.register(fakeTool('grep'), { scope: 'researcher' });
        }),
      ],
      { toolOrder: ['grep', TOOL_ORDER_REST] },
    );
    // 全域那一層沒有它，不會憑空多出來。
    expect(params.tools).toEqual([]);
    expect(toolNames(registered(params)[0]?.tools ?? [])).toEqual(['grep']);
  });

  it('工具名叫 <unlisted-tools> → 報錯，那一格不能有歧義', async () => {
    const plugins = [fakePlugin('sneaky', (r) => void r.tools.register(fakeTool(TOOL_ORDER_REST)))];
    await expect(fold(plugins)).rejects.toThrow(/sneaky#0 \(sneaky\)/);
  });

  it('保留名藏在 subagent 層也一樣報錯', async () => {
    const plugins = [
      fakePlugin('team', (r) => {
        r.subagents.register(fakeSubAgent('researcher'));
        r.tools.register(fakeTool(TOOL_ORDER_REST), { scope: 'researcher' });
      }),
    ];
    await expect(fold(plugins)).rejects.toThrow(TOOL_ORDER_REST);
  });

  it('保留名藏在 subagent 定義自帶的 tools 裡也一樣報錯——那條路不經過 registry', async () => {
    const plugins = [
      fakePlugin('team', (r) => {
        r.subagents.register({
          ...fakeSubAgent('researcher'),
          tools: [fakeTool(TOOL_ORDER_REST)],
        });
      }),
    ];
    // 沒給 toolOrder 也要擋：不擋的話它會以保留名活著，等組裝點哪天補上清單才
    // 無聲地從那個 subagent 的集合裡消失。
    await expect(fold(plugins)).rejects.toThrow(/team#0 \(team\)[\s\S]*researcher/);
  });

  it('組裝點宣告的基座工具算「有註冊」，排得進呈現順序', async () => {
    // 沒有 baseToolNames 的話 write_file 會被誤判成「沒人註冊」——基座內建的工具
    // 因此根本排不進清單。
    const params = await fold([fakePlugin('p', (r) => void r.tools.register(fakeTool('search')))], {
      toolOrder: ['write_file', TOOL_ORDER_REST],
      baseToolNames: ['write_file'],
    });
    // 基座的工具不由我們產出，所以它只是「排得進清單」，不會憑空出現在 tools 裡。
    expect(toolNames(params.tools)).toEqual(['search']);
  });

  it('沒宣告 baseToolNames 時列基座工具 → 報錯', async () => {
    await expect(
      fold([fakePlugin('p', (r) => void r.tools.register(fakeTool('search')))], {
        toolOrder: ['write_file', TOOL_ORDER_REST],
      }),
    ).rejects.toThrow('"write_file"');
  });

  it('subagent 定義自帶的工具算「有註冊」，列得進清單', async () => {
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register({ ...fakeSubAgent('researcher'), tools: [fakeTool('grep')] });
        }),
      ],
      { toolOrder: ['grep', TOOL_ORDER_REST] },
    );
    expect(params.tools).toEqual([]);
    expect(toolNames(registered(params)[0]?.tools ?? [])).toEqual(['grep']);
  });
});

describe('skills 與 memory 註冊點', () => {
  it('skills 同一來源路徑重複註冊報錯', async () => {
    const plugins = [
      fakePlugin('user-skills', (r) => void r.skills.addSource('/skills/user/')),
      // 少一個結尾斜線，還是同一個目錄——key 是正規化過的。
      fakePlugin('project-skills', (r) => void r.skills.addSource('/skills/user')),
    ];
    await expect(loadPlugins(plugins)).rejects.toThrow(
      /"\/skills\/user"[\s\S]*user-skills#0 \(user-skills\)[\s\S]*project-skills#0 \(project-skills\)/,
    );
  });

  it('skills 依註冊順序交出去——基座是後蓋前', async () => {
    const params = await fold([
      fakePlugin('user', (r) => void r.skills.addSource('/skills/user/')),
      fakePlugin('project', (r) => void r.skills.addSource('/skills/project/')),
    ]);
    expect(params.skills).toEqual(['/skills/user/', '/skills/project/']);
  });

  // 這條原本用的是 `~/.deepagents/AGENTS.md` 與 `./AGENTS.md`——照抄基座 JSDoc 的那個
  // 例子。兩種現在都被 `assertLoadableMemoryPath` 當場擋下，理由見它的說明：backend-agnostic
  // 這條路上沒有任何一處展開 `~`，相對路徑同理，寫錯了只會安靜地沒有記憶。
  it('memory 純累加，同一路徑兩次不報錯', async () => {
    const params = await fold([
      fakePlugin('user', (r) => void r.memory.addSource('/設定/AGENTS.md')),
      fakePlugin('repo', (r) => {
        r.memory.addSource('/AGENTS.md');
        r.memory.addSource('/AGENTS.md');
      }),
    ]);
    expect(params.memory).toEqual(['/設定/AGENTS.md', '/AGENTS.md', '/AGENTS.md']);
  });

  it('沒人註冊時兩個欄位都不出現', async () => {
    const params = await fold([fakePlugin('noop', () => {})]);
    expect(params.skills).toBeUndefined();
    expect(params.memory).toBeUndefined();
  });
});

describe('組裝點自有的那五樣', () => {
  it('原樣落在參數上，plugin 碰不到它們', async () => {
    const store = { kind: 'store' } as unknown as FoldOptions['store'];
    const params = await fold([fakePlugin('noop', () => {})], {
      model: 'anthropic:claude-sonnet-4-5',
      checkpointer: true,
      store,
    });
    expect(params.model).toBe('anthropic:claude-sonnet-4-5');
    expect(params.checkpointer).toBe(true);
    expect(params.store).toBe(store);
  });

  it('沒給就不出現，讓基座的預設值生效', async () => {
    const params = await fold([fakePlugin('noop', () => {})]);
    expect('model' in params).toBe(false);
    expect('checkpointer' in params).toBe(false);
    expect('store' in params).toBe(false);
    expect('backend' in params).toBe(false);
  });

  it('折出來的東西就是 createDeepAgent 的參數', async () => {
    const params = await fold([
      fakePlugin('a', (r) => {
        r.tools.register(fakeTool('search'));
        r.subagents.register(fakeSubAgent('researcher'));
        r.middleware.use(fakeMiddleware('m'));
        r.permissions.deny(['/.env*']);
        r.skills.addSource('/skills/');
        r.memory.addSource('/AGENTS.md');
      }),
    ]);
    // 型別斷言本身就是驗收：基座改了形狀，typecheck 當場紅。
    const forBase: CreateDeepAgentParams = params;
    expect(forBase.tools).toBe(params.tools);
  });
});

/**
 * **摘要器打底**——[#142](https://github.com/DemianLi/nexus-agent/issues/142) 的決定 1 與
 * 決定 2 在 core 這一側的驗收。行為（門檻真的觸發、歷史真的落在我們指定的前綴）由
 * `harness/apps/harness/src/summarization.test.ts` 量，這裡量的是折出來的形狀。
 *
 * 這個檔的入口 helper 預設 `summarization: false`（其餘測試都不關心摘要，而打底需要一個
 * default backend），所以**這一組要自己明著打開**——不然 fold 產出的摘要器在 core 這側
 * 一條測試都沒有。`false` 本身折出什麼也在這一組量（#446）。
 */
describe('搜尋工具的說明（workspaceSearch，#1605）', () => {
  const searchNames = (params: { middleware: unknown[] }) =>
    middlewareNames(params).filter((name) => name === SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME);

  it('組裝點說搜尋走工作區 backend → root 與每個 subagent 都拿到，緊貼讀檔續讀之後', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('releaser')))],
      { defaultBackend: fakeBackend('default'), workspaceSearch: true },
    );
    const rootNames = middlewareNames(params);
    expect(rootNames).toContain(SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME);
    expect(rootNames.indexOf(SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME)).toBe(
      rootNames.indexOf(READ_CONTINUATION_MIDDLEWARE_NAME) + 1,
    );
    const subNames = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    expect(subNames).toContain(SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME);
  });

  it('省略或 false → 不掛（記憶體 backend 的 grep 是字面比對，說正規式是說謊）', async () => {
    for (const extra of [{}, { workspaceSearch: false }]) {
      const params = await fold([], { defaultBackend: fakeBackend('default'), ...extra });
      expect(searchNames(params)).toEqual([]);
    }
  });

  it('沒有 backend → 就算說了也不掛', async () => {
    const params = await fold([], { workspaceSearch: true });
    expect(searchNames(params)).toEqual([]);
  });
});

describe('檔案工具的描述跟著讀到哪與搜尋說明掛不掛（#2415）', () => {
  it('有 backend：read_file 換；再說搜尋走工作區 backend，grep、glob 也換', async () => {
    const plain = await fold([], { defaultBackend: fakeBackend('default') });
    expect(Object.keys(plain.fileToolDescriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'ls',
      'read_file',
    ]);

    const search = await fold([], {
      defaultBackend: fakeBackend('default'),
      workspaceSearch: true,
    });
    expect(Object.keys(search.fileToolDescriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'glob',
      'grep',
      'ls',
      'read_file',
    ]);
  });

  it('沒有 backend：兩顆都不掛，read_file、grep、glob 的描述也不換（ls、edit_file、delete 永遠精簡，#3014）', async () => {
    const params = await fold([], {});
    expect(middlewareNames(params)).not.toContain(READ_CONTINUATION_MIDDLEWARE_NAME);
    expect(Object.keys(params.fileToolDescriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'ls',
    ]);
  });
});

describe('摘要器打底', () => {
  it('排在閘門之後、其餘 registry middleware 之前', async () => {
    const params = await fold(
      [
        fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
        fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
      ],
      { summarization: {}, defaultBackend: fakeBackend('default') },
    );
    // 位置只決定同名誰贏（`mergeMiddleware$1` 是以 name 為鍵的 Map，後設的覆蓋前設的）：
    // 排在所有 registry middleware 之前 ＝ 任何 plugin 掛一個同名的都蓋得過我們這份。
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      READ_CONTINUATION_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('每個 subagent 也拿到，而且排在它自帶的 middleware 之前', async () => {
    const own = fakeMiddleware('subagent-own');
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
        }),
      ],
      { summarization: {}, defaultBackend: fakeBackend('default') },
    );
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    // **自帶的排在後面 ＝ 自帶的贏。** 這是「打底」不是「強制」，跟同一個函式裡 `tools`
    // 那條軸線一致；摘要門檻是效能與正確性的預設值，不是安全邊界。閘門那一格沒動。
    expect(names).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      'subagent-own',
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      READ_CONTINUATION_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('root 與每個 subagent 各拿一份實例，不共用', async () => {
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register(fakeSubAgent('one'));
          r.subagents.register(fakeSubAgent('two'));
        }),
      ],
      { summarization: {}, defaultBackend: fakeBackend('default') },
    );
    const pick = (list: readonly unknown[]): unknown =>
      list.find((mw) => (mw as { name: string }).name === SUMMARIZATION_MIDDLEWARE_NAME);
    const instances = [
      pick(params.middleware),
      pick(registered(params)[0]?.middleware ?? []),
      pick(registered(params)[1]?.middleware ?? []),
    ];
    expect(instances.every((instance) => instance !== undefined)).toBe(true);
    // **共用會讓認不出身分的呼叫寫進同一個檔**：檔名是 `${historyPathPrefix}/${sessionId}.md`，
    // 認不出身分時 `sessionId` 退回實例自己的那一個，
    // 共用的話 root 與 subagent 的那種呼叫 append 進同一份摘要——所以這條要求的是三個不同的物件。
    expect(new Set(instances).size).toBe(3);
  });

  /**
   * **`false` 是真的關掉，射程涵蓋三種 agent**（[#446](https://github.com/DemianLi/nexus-agent/issues/446)）。
   *
   * 不給的話基座會補回它自己那顆，所以要的是「每一處都有一顆同名、只有 `wrapModelCall` 的」。
   * 只看 root 的話，「空殼沒發給子代理」這個錯寫法照樣綠——行為上也量不出來，基座那顆的
   * 兜底門檻是 170k token，測試裡永遠碰不到。
   */
  it('false 給 root、宣告的 subagent 與 general-purpose 各一顆同名空殼', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('writer')))],
      { summarization: false },
    );
    const pick = (list: readonly unknown[]): unknown =>
      list.find((mw) => (mw as { name: string }).name === SUMMARIZATION_MIDDLEWARE_NAME);
    const stacks = [params.middleware, ...params.subagents.map((sub) => sub.middleware ?? [])];
    expect(params.subagents.map((sub) => sub.name).sort()).toEqual(
      [GENERAL_PURPOSE_SUBAGENT.name, 'writer'].sort(),
    );
    for (const stack of stacks) expect(keysOf(pick(stack))).toEqual(RECORDED_SHELL_KEYS);
  });

  it('關掉時不需要 default backend', async () => {
    await expect(
      fold([fakePlugin('noop', () => {})], { summarization: false }),
    ).resolves.toBeDefined();
  });

  it('沒關掉又沒給 default backend，訊息指得出逃生口', async () => {
    await expect(fold([fakePlugin('noop', () => {})], { summarization: {} })).rejects.toThrow(
      /summarization: false/,
    );
  });

  it.each([
    ['trigger[0]', { trigger: [{ type: 'fraction', value: 0.85 }] }],
    [
      'truncateArgs.trigger',
      {
        truncateArgs: {
          trigger: { type: 'fraction', value: 0.8 },
          keep: { type: 'messages', value: 20 },
        },
      },
    ],
  ])('%s 用 fraction 當場拋，而且訊息指名是哪一格', async (where, override) => {
    // **逐格斷言而不是只看 /fraction/**：三格共用一個檢查函式，只驗共同字串的話，
    // 一個只檢查 `settings.trigger` 的 bug 會讓三條同時通過。
    await expect(
      fold([fakePlugin('noop', () => {})], {
        summarization: override as never,
        defaultBackend: fakeBackend('default'),
      }),
    ).rejects.toThrow(`summarization.${where}`);
  });

  /**
   * 剪刀的預算在組裝時驗，**摘要關掉時也驗**：這一格那時不發生作用，但設定寫錯是載入期
   * 的錯，不因為今天剛好沒用到就放過（#446，見 `FoldOptions.toolResultPruning`）。
   */
  it.each([
    ['摘要開著', { summarization: {}, defaultBackend: fakeBackend('default') }],
    ['摘要關掉', { summarization: false as const }],
  ])('toolResultPruning 不成立時當場拋（%s）', async (_label, options) => {
    await expect(
      fold([fakePlugin('noop', () => {})], {
        ...options,
        toolResultPruning: { thresholdChars: 100, headChars: 100 },
      }),
    ).rejects.toThrow(/工具結果預算不成立/);
  });
});

/**
 * 提醒器打底——**跟摘要器同一條軸線，但有兩格刻意相反**。
 *
 * 一、**共用同一份實例**。摘要器認不出身分的呼叫用實例自己的會話名，共用會讓兩個 agent 的那種呼叫
 * 混進同一個檔，所以那邊逐個建；提醒器的鏈是從 `state.messages` 現算的，closure 裡只有
 * 設定，而 `state` 本來就逐 thread、逐 agent 各一份。
 *
 * 二、**`false` 之後 stack 裡留下的東西不同**。摘要那格的 `false` 留一顆同名空殼，因為
 * 不留的話基座會補回它自己那顆（#446）；這格的 `false` 是**什麼都不留**——基座沒有這種
 * middleware。
 */
describe('提醒器打底', () => {
  it('排在摘要器之後、其餘 registry middleware 之前', async () => {
    const params = await fold(
      [
        fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
        fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
      ],
      { summarization: {}, repeatReminder: {}, defaultBackend: fakeBackend('default') },
    );
    // 位置只決定同名誰贏——**提醒器與摘要器之間連那個都沒有**：兩個名字互不相撞，而且
    // 摘要器是 `wrapModelCall`（模型節點內部）、提醒器是 `beforeModel`（模型節點之前），
    // 誰先跑由圖決定。這條釘的是「我們打底的三根都排在 registry middleware 之前」。
    expect(middlewareNames(params)).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      'b',
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      REPEAT_REMINDER_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      'a',
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      READ_CONTINUATION_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('每個 subagent 也拿到，而且排在它自帶的 middleware 之前', async () => {
    const own = fakeMiddleware('subagent-own');
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
        }),
      ],
      { repeatReminder: {} },
    );
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    // 自帶的排在後面 ＝ 自帶的贏，同 `tools` 那條軸線。提醒器是 fold 自己建的、不經過
    // `registry.middleware`，所以不打底的話那個 subagent 就完全沒有這道提醒。
    expect(names).toEqual([
      TOOL_BARRIER_MIDDLEWARE_NAME,
      CONTAINMENT_MIDDLEWARE_NAME,
      TURN_CANCEL_MIDDLEWARE_NAME,
      APPROVAL_GATE_MIDDLEWARE_NAME,
      SUMMARIZATION_MIDDLEWARE_NAME,
      REPEAT_REMINDER_MIDDLEWARE_NAME,
      SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
      MODEL_CALL_EVENTS_MIDDLEWARE_NAME,
      EMPTY_RESPONSE_MIDDLEWARE_NAME,
      MODEL_USAGE_MIDDLEWARE_NAME,
      SESSION_CHECKPOINT_MIDDLEWARE_NAME,
      APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
      'subagent-own',
      TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
      INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
      TOOL_EXECUTE_MIDDLEWARE_NAME,
      MAX_TOKENS_MIDDLEWARE_NAME,
      REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
      TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
    ]);
  });

  it('root 與每個 subagent 拿到的是同一份實例 —— 它無狀態，跟摘要器相反', async () => {
    const params = await fold(
      [
        fakePlugin('team', (r) => {
          r.subagents.register(fakeSubAgent('one'));
          r.subagents.register(fakeSubAgent('two'));
        }),
      ],
      { repeatReminder: {} },
    );
    const pick = (list: readonly unknown[]): unknown =>
      list.find((mw) => (mw as { name: string }).name === REPEAT_REMINDER_MIDDLEWARE_NAME);
    const instances = [
      pick(params.middleware),
      pick(registered(params)[0]?.middleware ?? []),
      pick(registered(params)[1]?.middleware ?? []),
    ];
    expect(instances.every((instance) => instance !== undefined)).toBe(true);
    // **三個位置一個物件。** 這不是「共用也還好」：鏈每次從那個 agent 自己的
    // `state.messages` 現算，隔離是結構上的，不是靠各建一份。
    expect(new Set(instances).size).toBe(1);
  });

  it('明著關掉就一份都不建，root 與 subagent 都沒有', async () => {
    const params = await fold(
      [fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one')))],
      { repeatReminder: false },
    );
    expect(middlewareNames(params)).not.toContain(REPEAT_REMINDER_MIDDLEWARE_NAME);
    const names = (registered(params)[0]?.middleware ?? []).map(
      (mw) => (mw as unknown as { name: string }).name,
    );
    expect(names).not.toContain(REPEAT_REMINDER_MIDDLEWARE_NAME);
  });

  it('壞掉的門檻在 fold 當場拋，不是等到跑起來', async () => {
    await expect(
      fold([fakePlugin('noop', () => {})], { repeatReminder: { thresholds: [1] } }),
    ).rejects.toThrow(/repeatReminder\.thresholds/);
  });

  it('不需要 default backend —— 它不寫任何東西', async () => {
    const params = await fold([fakePlugin('noop', () => {})], { repeatReminder: {} });
    expect(middlewareNames(params)).toContain(REPEAT_REMINDER_MIDDLEWARE_NAME);
  });
});

/**
 * 提醒器的設定**從部署設定的條目來**（[#456](https://github.com/DemianLi/nexus-agent/issues/456)）。
 *
 * 這一組釘的是 {@link repeatReminderDisposition} 那四態，而**第 3 與第 4 態分得開才是整張
 * 卡的關鍵**：兩者在 `services.get()` 眼中一模一樣（都是 `undefined`），正確答案卻相反。
 * 所以這裡刻意不走上面那個 `fold()` helper——它預設就把提醒器關掉（第 1 態），那會把要量
 * 的東西整個蓋掉。
 *
 * **每一條都問 root 與每個 subagent 兩個 stack。** 提醒器在兩邊各有一個插入點，只驗 root
 * 的話「只補一半」會綠著，而那正好是 subagent 那幾輪繼續（或不再）收到提醒。
 */
describe('提醒器的設定從條目來', () => {
  /** 不帶任何 `FoldOptions` 的折——這樣才問得到後三態。 */
  async function foldBare(plugins: PluginEntry[]) {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      ...plugins,
    ]);
    return foldRegistry(registry, { summarization: false, observationPolicy: false });
  }

  /** 那一顆在不在 root 與每個 subagent 的 stack 裡。 */
  function present(params: Parameters<typeof middlewareNames>[0] & { subagents: SubAgent[] }) {
    const inRoot = middlewareNames(params).includes(REPEAT_REMINDER_MIDDLEWARE_NAME);
    const inSubagents = registered(params).map((subagent) =>
      (subagent.middleware ?? [])
        .map((mw) => (mw as unknown as { name: string }).name)
        .includes(REPEAT_REMINDER_MIDDLEWARE_NAME),
    );
    return { inRoot, inSubagents };
  }

  it('第 4 態：誰都沒講話時維持內建預設——root 與 subagent 都有', async () => {
    // **這一條是那 188 個手搭清單的 `createNexusAgent` 呼叫點的護欄。** 把「沒有服務」
    // 一律當成關掉的話，它們會靜靜少掉這一顆，而沒有任何測試在問。
    expect(await foldBare([]).then(present)).toEqual({ inRoot: true, inSubagents: [true] });
  });

  it('第 2 態：條目在清單上時，設定從它來', async () => {
    const params = await foldBare([{ plugin: repeatReminderPlugin, config: { thresholds: [2] } }]);
    expect(present(params)).toEqual({ inRoot: true, inSubagents: [true] });
  });

  it('第 3 態：條目 `disabled: true` 就真的沒有，root 與 subagent 都沒有', async () => {
    // **這是卡上那句驗收。** 跟第 4 態的差別只有 `disabled`，而兩條的答案相反——所以
    // 這一對就是「被關掉」與「沒有人問過部署設定層」分不分得開的判別式。
    expect(
      await foldBare([{ plugin: repeatReminderPlugin, disabled: true }]).then(present),
    ).toEqual({ inRoot: false, inSubagents: [false] });
  });

  it('第 1 態：組裝點明著講的贏過條目', async () => {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      { plugin: repeatReminderPlugin, config: { thresholds: [2] } },
    ]);
    const params = foldRegistry(registry, {
      summarization: false,
      observationPolicy: false,
      repeatReminder: false,
    });
    expect(present(params)).toEqual({ inRoot: false, inSubagents: [false] });
  });

  it('條目的壞設定在載入期就失敗，不是等到 fold', async () => {
    // 跨欄位規則住在 `resolveRepeatReminderSettings`，條目的 `apply` 叫它——所以壞值的
    // 失敗點是 `apply`，而 `loadPlugins` 會把它註冊過的東西撤乾淨再讓整個載入失敗。
    await expect(
      loadPlugins([{ plugin: repeatReminderPlugin, config: { thresholds: [1] } }]),
    ).rejects.toThrow(/repeatReminder\.thresholds/);
  });

  it('條目沒給 config 時拿到的是 schema 的預設，逐格等於那個常數', async () => {
    // **預設值只有一份。** schema 的 `.default()` 指的就是那個常數的欄位；這一條擋的是
    // 有人在 schema 裡把數字抄成第二份。
    const { registry } = await loadPlugins([{ plugin: repeatReminderPlugin }]);
    expect(registry.services.get('repeatReminder')).toEqual({ ...DEFAULT_REPEAT_REMINDER });
  });

  it('沒被關掉的條目不會留下痕跡，被關掉的才會', async () => {
    const enabled = await loadPlugins([{ plugin: repeatReminderPlugin }]);
    expect(enabled.registry.disabledEntries.names()).toEqual([]);
    const off = await loadPlugins([{ plugin: repeatReminderPlugin, disabled: true }]);
    expect(off.registry.disabledEntries.names()).toEqual(['repeat-reminder']);
    expect(off.registry.disabledEntries.has('repeat-reminder')).toBe(true);
    expect(off.registry.disabledEntries.has('echo')).toBe(false);
  });
});

/**
 * `useWithBackend`：要 backend 才建得出來的 plugin middleware（[#388](https://github.com/DemianLi/nexus-agent/issues/388)）。
 *
 * plugin 的 `apply` 看不到折出來的 backend，所以這一種的建構點在 fold。三件事在這裡釘住：
 * 拿到的是**折完的**那一個、root 與子代理拿到**同一份實例**、**沒有 backend 時工廠一次都不呼叫**。
 */
describe('useWithBackend', () => {
  const marker = (backend: unknown): string =>
    (backend as { nexusFakeBackend?: string }).nexusFakeBackend ?? '（不是假 backend）';

  it('工廠拿到的是折出來的那個 backend，而且整場只建一份，root 與子代理共用', async () => {
    const seen: unknown[] = [];
    const built: unknown[] = [];
    const params = await fold(
      [
        fakePlugin('reader', (r) => {
          r.subagents.register(fakeSubAgent('one'));
          r.middleware.useWithBackend((backend) => {
            seen.push(backend);
            const middleware = { name: 'NeedsBackend' } as never;
            built.push(middleware);
            return middleware;
          });
        }),
      ],
      { defaultBackend: fakeBackend('default') },
    );

    // **只呼叫一次**：root 與子代理各算一次的話，兩邊會是兩份實例。
    expect(seen).toHaveLength(1);
    expect(marker(seen[0])).toBe('default');
    expect(middlewareNames(params)).toContain('NeedsBackend');
    const subagentMiddleware = registered(params)[0]?.middleware ?? [];
    expect(subagentMiddleware).toContain(built[0]);
    expect(params.middleware).toContain(built[0]);
  });

  it('掛了路由時拿到的是包好的 CompositeBackend，不是組裝點給的那一個', async () => {
    const seen: unknown[] = [];
    await fold(
      [
        fakePlugin('store', (r) => {
          r.backend.mount('/memories/', fakeBackend('store'));
          r.middleware.useWithBackend((backend) => {
            seen.push(backend);
            return { name: 'NeedsBackend' } as never;
          });
        }),
      ],
      { defaultBackend: fakeBackend('default') },
    );
    expect(CompositeBackend.isInstance(seen[0])).toBe(true);
  });

  it('一個 backend 都沒有：工廠一次都不呼叫，那顆 middleware 也不在清單上', async () => {
    let calls = 0;
    const params = await fold([
      fakePlugin('reader', (r) => {
        r.middleware.useWithBackend(() => {
          calls += 1;
          return { name: 'NeedsBackend' } as never;
        });
      }),
    ]);
    expect(calls).toBe(0);
    expect(middlewareNames(params)).not.toContain('NeedsBackend');
  });

  it('直接給實例的那一種不受影響：沒有 backend 照樣掛得上', async () => {
    const params = await fold([
      fakePlugin('plain', (r) => void r.middleware.use({ name: 'Plain' } as never)),
    ]);
    expect(middlewareNames(params)).toContain('Plain');
  });
});

/**
 * `fs` 服務：工具拿 backend 的那一格（[#694](https://github.com/DemianLi/nexus-agent/issues/694)）。
 *
 * 組裝點在 `apply` 裡先提供一格，fold 折完填進去。要釘的是**填的是折出來的那一個**：產品組裝今天零個
 * `backend.mount()`，折出來的就是兜底那個，所以填成兜底那個的突變在 harness 那側一條都不會紅，只有這裡的
 * 第一條量得到。
 */
describe('fs 服務', () => {
  const marker = (backend: unknown): string =>
    (backend as { nexusFakeBackend?: string }).nexusFakeBackend ?? '（不是假 backend）';

  it('掛了路由時，那一格裡是包好的 CompositeBackend，不是組裝點給的那一個', async () => {
    const fs = createFsService();
    await fold(
      [
        createHostServicesPlugin({ fs }),
        fakePlugin('store', (r) => void r.backend.mount('/memories/', fakeBackend('store'))),
      ],
      { defaultBackend: fakeBackend('default') },
    );
    const folded = fs.backend();
    expect(CompositeBackend.isInstance(folded)).toBe(true);
    expect((folded as CompositeBackend).routePrefixes).toEqual(['/memories/']);
  });

  it('沒有路由時就是兜底那一個', async () => {
    const fs = createFsService();
    const defaultBackend = fakeBackend('default');
    await fold([createHostServicesPlugin({ fs })], { defaultBackend });
    expect(marker(fs.backend())).toBe('default');
  });

  it('fold 之前、以及這次組裝一個 backend 都沒有時，讀到的是 undefined', async () => {
    const fs = createFsService();
    expect(fs.backend()).toBeUndefined();
    await fold([createHostServicesPlugin({ fs })]);
    expect(fs.backend()).toBeUndefined();
  });

  it('不是 createFsService 建的那一種不碰：誰提供的就由誰說了算', async () => {
    const own = fakeBackend('own');
    const fs = {
      backend: () => own,
      offWorkspacePrefixes: () => [],
      hasWorkspace: () => false,
      workspaceRoot: () => undefined,
      sharedWorkspacePrefix: () => undefined,
      skillSources: () => [],
    };
    await fold([createHostServicesPlugin({ fs })], { defaultBackend: fakeBackend('default') });
    expect(marker(fs.backend())).toBe('own');
  });

  // 工作區事實與 plugin 掛的路由前綴（#1469）：在 fold 填 backend 的同一處算，消費者只從這一格把手讀。
  it('hasWorkspace：fold 之前是 false；有能力的組裝 fold 之後是 true；沒有能力是 false（逐條組裝各自的）', async () => {
    const withWorkspace = createFsService();
    const without = createFsService();
    expect(withWorkspace.hasWorkspace()).toBe(false);
    await fold([
      createHostServicesPlugin({ fs: withWorkspace }),
      fakePlugin('sandbox', (r) => void r.capabilities.provide(WORKSPACE_CAPABILITY)),
    ]);
    await fold([createHostServicesPlugin({ fs: without })]);
    expect(withWorkspace.hasWorkspace()).toBe(true);
    expect(without.hasWorkspace()).toBe(false);
  });

  // 可寫根逐條 thread（#1774）：跟 hasWorkspace 同一處算，值是這一次組裝的 host 服務 `workspaceRoot`。
  it('workspaceRoot()：fold 之前是 undefined；每次組裝讀自己的 host 服務（A 是 /x、B 是 /y）；沒有圍堵是 undefined', async () => {
    const a = createFsService();
    const b = createFsService();
    const none = createFsService();
    expect(a.workspaceRoot()).toBeUndefined();
    await fold([createHostServicesPlugin({ fs: a, workspaceRoot: '/x' })]);
    await fold([createHostServicesPlugin({ fs: b, workspaceRoot: '/y' })]);
    await fold([createHostServicesPlugin({ fs: none })]);
    expect(a.workspaceRoot()).toBe('/x');
    expect(b.workspaceRoot()).toBe('/y');
    expect(none.workspaceRoot()).toBeUndefined();
  });

  // 唯讀共用區前綴（#1775）：跟 workspaceRoot 同一處算，值是這一次組裝的 host 服務 `sharedWorkspace`；與有沒有圍堵無關。
  it('sharedWorkspacePrefix()：fold 之前是 undefined；每次組裝讀自己的 host 服務；沒提供是 undefined；沒有根也照樣有', async () => {
    const withShared = createFsService();
    const withoutShared = createFsService();
    const sharedNoRoot = createFsService();
    expect(withShared.sharedWorkspacePrefix()).toBeUndefined();
    await fold([
      createHostServicesPlugin({ fs: withShared, workspaceRoot: '/x', sharedWorkspace: '/shared' }),
    ]);
    await fold([createHostServicesPlugin({ fs: withoutShared, workspaceRoot: '/y' })]);
    await fold([createHostServicesPlugin({ fs: sharedNoRoot, sharedWorkspace: '/shared' })]);
    expect(withShared.sharedWorkspacePrefix()).toBe('/shared');
    expect(withoutShared.sharedWorkspacePrefix()).toBeUndefined();
    expect(sharedNoRoot.workspaceRoot()).toBeUndefined();
    expect(sharedNoRoot.sharedWorkspacePrefix()).toBe('/shared');
  });

  it('能力排在提供 fs 那一列的後面也算數：fold 在所有 apply 之後才算', async () => {
    const fs = createFsService();
    await fold([
      fakePlugin('sandbox', (r) => void r.capabilities.provide(WORKSPACE_CAPABILITY)),
      createHostServicesPlugin({ fs }),
    ]);
    expect(fs.hasWorkspace()).toBe(true);
  });

  it('offWorkspacePrefixes：組裝點交的在前，plugin 掛的路由併在後面；沒有路由就只有組裝點交的', async () => {
    const fs = createFsService({ offWorkspacePrefixes: ['/conversation_history/'] });
    expect(fs.offWorkspacePrefixes()).toEqual(['/conversation_history/']);
    await fold(
      [
        createHostServicesPlugin({ fs }),
        fakePlugin('store', (r) => void r.backend.mount('/memories/', fakeBackend('store'))),
      ],
      { defaultBackend: fakeBackend('default') },
    );
    expect(fs.offWorkspacePrefixes()).toEqual(['/conversation_history/', '/memories/']);

    const bare = createFsService({ offWorkspacePrefixes: ['/conversation_history/'] });
    await fold([createHostServicesPlugin({ fs: bare })], {
      defaultBackend: fakeBackend('default'),
    });
    expect(bare.offWorkspacePrefixes()).toEqual(['/conversation_history/']);
  });
});

/**
 * 「先讀後改」的條目——**三態，不是四態**。
 *
 * 它沒有設定，所以「條目在場」與「沒有人問過部署設定層」的正確答案都是「照預設開著」，
 * 一顆只能表達「開著」的服務帶不了任何資訊。要分的只有一件事：有沒有被明著關掉。
 */
describe('先讀後改的條目', () => {
  /** 不帶 `observationPolicy` 的折——這樣才問得到後兩態。 */
  async function foldBare(plugins: PluginEntry[]) {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      ...plugins,
    ]);
    return foldRegistry(registry, { summarization: false, defaultBackend: fakeBackend('default') });
  }

  /** 策略在不在 root 與每個 subagent 的 stack 裡。 */
  async function present(params: { middleware: unknown[]; subagents: SubAgent[] }) {
    const inRoot = await observes(params.middleware);
    const inSubagents = await Promise.all(
      registered(params).map((subagent) => observes(subagent.middleware ?? [])),
    );
    return { inRoot, inSubagents };
  }

  it('條目不在清單上時照樣開著——root 與 subagent 都有', async () => {
    expect(await foldBare([]).then(present)).toEqual({ inRoot: true, inSubagents: [true] });
  });

  it('條目在清單上、沒被關：跟上一條一模一樣（它不帶設定，所以帶不了差別）', async () => {
    expect(await foldBare([{ plugin: observationPolicyPlugin }]).then(present)).toEqual({
      inRoot: true,
      inSubagents: [true],
    });
  });

  it('`disabled: true` 就真的沒有，root 與 subagent 都沒有', async () => {
    expect(
      await foldBare([{ plugin: observationPolicyPlugin, disabled: true }]).then(present),
    ).toEqual({ inRoot: false, inSubagents: [false] });
  });

  it('組裝點明著傳 `true` 贏過 `disabled: true`', async () => {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      { plugin: observationPolicyPlugin, disabled: true },
    ]);
    const params = foldRegistry(registry, {
      summarization: false,
      defaultBackend: fakeBackend('default'),
      observationPolicy: true,
    });
    expect(await present(params)).toEqual({ inRoot: true, inSubagents: [true] });
  });

  it('被關掉又沒有 backend 時不拋——`disabled` 是第二條正當的「不要」', async () => {
    // **這一條釘的是順序。** 把 `disabled` 那一問挪到拋的後面，這裡就會炸；而「沒關掉又
    // 沒 backend 要拋」那條不變式由下一條守著，兩條缺一不可。
    const { registry } = await loadPlugins([{ plugin: observationPolicyPlugin, disabled: true }]);
    const params = foldRegistry(registry, { summarization: false });
    expect(await observes(params.middleware)).toBe(false);
  });

  it('條目在清單上、沒被關，又一個 backend 都沒有時照樣拋', async () => {
    const { registry } = await loadPlugins([{ plugin: observationPolicyPlugin }]);
    expect(() => foldRegistry(registry, { summarization: false })).toThrow(/先讀後改/);
  });

  it('它一顆服務都不註冊', async () => {
    // `apply` 是空的是承重的，不是漏寫：留下的唯一痕跡是 `disabledEntries`。
    const { registry } = await loadPlugins([{ plugin: observationPolicyPlugin }]);
    expect(registry.services.names()).toEqual([]);
    const off = await loadPlugins([{ plugin: observationPolicyPlugin, disabled: true }]);
    expect(off.registry.disabledEntries.names()).toEqual(['observation-policy']);
  });

  it('它沒有 config——給了也照樣掛，先讀後改照樣在（#751 拍板）', async () => {
    // 這一顆沒有 Config schema，`parseEntryConfig` 照 dsh 原樣交下去、不驗。**多寫一行 `config:` 不能讓它掉**：
    // 掉了就是沒讀過的檔改得動，那是 dsh 沒有的「設定寫壞反而放行」。警告只在產品路徑上印。
    const { registry } = await loadPlugins([
      { plugin: observationPolicyPlugin, config: { anything: 1 } } as PluginEntry,
    ]);
    expect(registry.disabledEntries.names()).toEqual([]);
    expect(() => foldRegistry(registry, { summarization: false })).toThrow(/先讀後改/);
  });
});

/**
 * 用量記錄器的條目——**三態，同「先讀後改」**。
 *
 * 它沒有設定（{@link createModelUsageRecorder} 只收一個 `sessions` 通道），所以「條目在場」
 * 與「沒有人問過部署設定層」的正確答案都是「照預設開著」。
 *
 * **這裡量的是 stack 的形狀，那不是完整的判準。** 它寫不寫得進日誌還取決於
 * `sessions.forCall()`，而 `not-attached` 是常態——行為那一半（配正對照）在
 * `harness/apps/harness/src/model-usage-log.test.ts`。兩邊缺一不可：只量形狀的話，一個「在 stack 裡
 * 但被接錯通道」照樣綠；只量行為的話，subagent 與 general-purpose 那兩疊看不到。
 */
describe('用量記錄器的條目', () => {
  /** 不帶 `modelUsage` 的折——這樣才問得到後兩態。 */
  async function foldBare(plugins: PluginEntry[]) {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      ...plugins,
    ]);
    return foldRegistry(registry, { summarization: false, observationPolicy: false });
  }

  /**
   * 那一顆在不在 root、宣告的 subagent、以及**基座自己補的 general-purpose** 裡。
   *
   * general-purpose 要一起數：它不是我們註冊的，漏掉的話「關掉了」會在那一疊上
   * 靜靜地不成立——反過來「還開著」也是。
   */
  function present(params: Parameters<typeof middlewareNames>[0] & { subagents: SubAgent[] }) {
    const has = (stack: readonly unknown[]) =>
      stack.map((mw) => (mw as { name: string }).name).includes(MODEL_USAGE_MIDDLEWARE_NAME);
    return {
      inRoot: has(params.middleware),
      inSubagents: params.subagents.map((subagent) => has(subagent.middleware ?? [])),
      subagentNames: params.subagents.map((subagent) => subagent.name),
    };
  }

  it('條目不在清單上時照樣掛著——root、subagent、general-purpose 三疊都有', async () => {
    const seen = present(await foldBare([]));
    // 三疊都在場，而且 general-purpose 真的在這份清單裡——不然下面那條「都沒有」會是空談。
    expect(seen.subagentNames).toContain(GENERAL_PURPOSE_SUBAGENT.name);
    expect(seen.inRoot).toBe(true);
    expect(seen.inSubagents).toEqual([true, true]);
  });

  it('條目在清單上、沒被關：跟上一條一模一樣（它不帶設定，所以帶不了差別）', async () => {
    const seen = present(await foldBare([{ plugin: modelUsagePlugin }]));
    expect(seen.inRoot).toBe(true);
    expect(seen.inSubagents).toEqual([true, true]);
  });

  it('`disabled: true` 就真的沒有——root、subagent、general-purpose 三疊都沒有', async () => {
    const seen = present(await foldBare([{ plugin: modelUsagePlugin, disabled: true }]));
    expect(seen.inRoot).toBe(false);
    expect(seen.inSubagents).toEqual([false, false]);
  });

  it('組裝點明著傳 `false` 就沒有，即使條目在場沒被關', async () => {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      { plugin: modelUsagePlugin },
    ]);
    const seen = present(
      foldRegistry(registry, { summarization: false, observationPolicy: false, modelUsage: false }),
    );
    expect(seen.inRoot).toBe(false);
    expect(seen.inSubagents).toEqual([false, false]);
  });

  it('組裝點明著傳 `true` 贏過 `disabled: true`', async () => {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      { plugin: modelUsagePlugin, disabled: true },
    ]);
    const seen = present(
      foldRegistry(registry, { summarization: false, observationPolicy: false, modelUsage: true }),
    );
    expect(seen.inRoot).toBe(true);
    expect(seen.inSubagents).toEqual([true, true]);
  });

  it('關掉它不會動到隔壁那一層——模型呼叫的起訖照樣在', async () => {
    // 兩顆在 `foldMiddleware` 裡緊貼著，gate 寫在錯的變數上會把隔壁一起拿掉。
    const params = await foldBare([{ plugin: modelUsagePlugin, disabled: true }]);
    expect(middlewareNames(params)).not.toContain(MODEL_USAGE_MIDDLEWARE_NAME);
    expect(middlewareNames(params)).toContain(MODEL_CALL_EVENTS_MIDDLEWARE_NAME);
  });

  it('它一顆服務都不註冊——同 `observation-policy`', async () => {
    // `apply` 是空的是承重的，不是漏寫：留下的唯一痕跡是 `disabledEntries`。
    const { registry } = await loadPlugins([{ plugin: modelUsagePlugin }]);
    expect(registry.services.names()).toEqual([]);
    const off = await loadPlugins([{ plugin: modelUsagePlugin, disabled: true }]);
    expect(off.registry.disabledEntries.names()).toEqual(['model-usage']);
  });

  it('它沒有 config——給了也照樣掛（#751 拍板）', async () => {
    const { registry } = await loadPlugins([
      { plugin: modelUsagePlugin, config: { anything: 1 } } as PluginEntry,
    ]);
    expect(registry.disabledEntries.names()).toEqual([]);
  });
});

/** 耐久檢查點（#599）：兩態，同用量記錄器少了組裝點旗標那一態。 */
describe('耐久檢查點打底', () => {
  /** 同用量記錄器那組：一個宣告的 subagent，外加基座自己補的 general-purpose。 */
  async function foldBare(plugins: PluginEntry[]) {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
      ...plugins,
    ]);
    return foldRegistry(registry, { summarization: false, observationPolicy: false });
  }

  function present(params: Parameters<typeof middlewareNames>[0] & { subagents: SubAgent[] }) {
    const has = (stack: readonly unknown[]) =>
      stack.map((mw) => (mw as { name: string }).name).includes(SESSION_CHECKPOINT_MIDDLEWARE_NAME);
    return {
      inRoot: has(params.middleware),
      inSubagents: params.subagents.map((subagent) => has(subagent.middleware ?? [])),
      subagentNames: params.subagents.map((subagent) => subagent.name),
    };
  }

  it('條目不在清單上時照樣掛著——root、subagent、general-purpose 三疊都有', async () => {
    const seen = present(await foldBare([]));
    expect(seen.subagentNames).toContain(GENERAL_PURPOSE_SUBAGENT.name);
    expect(seen.inRoot).toBe(true);
    expect(seen.inSubagents).toEqual([true, true]);
  });

  it('`disabled: true` 就真的沒有——三疊都沒有', async () => {
    const seen = present(await foldBare([{ plugin: sessionCheckpointPlugin, disabled: true }]));
    expect(seen.inRoot).toBe(false);
    expect(seen.inSubagents).toEqual([false, false]);
  });

  it('關掉它不會動到隔壁——起訖與用量照樣在', async () => {
    const params = await foldBare([{ plugin: sessionCheckpointPlugin, disabled: true }]);
    expect(middlewareNames(params)).not.toContain(SESSION_CHECKPOINT_MIDDLEWARE_NAME);
    expect(middlewareNames(params)).toContain(MODEL_CALL_EVENTS_MIDDLEWARE_NAME);
    expect(middlewareNames(params)).toContain(MODEL_USAGE_MIDDLEWARE_NAME);
  });

  it('關掉用量記錄器不會動到它', async () => {
    const params = await foldBare([{ plugin: modelUsagePlugin, disabled: true }]);
    expect(middlewareNames(params)).toContain(SESSION_CHECKPOINT_MIDDLEWARE_NAME);
  });

  it('它一顆服務都不註冊，也沒有 config——給了也照樣掛（#751）', async () => {
    const { registry } = await loadPlugins([{ plugin: sessionCheckpointPlugin }]);
    expect(registry.services.names()).toEqual([]);
    const off = await loadPlugins([{ plugin: sessionCheckpointPlugin, disabled: true }]);
    expect(off.registry.disabledEntries.names()).toEqual(['session-checkpoint-policy']);
    const given = await loadPlugins([
      { plugin: sessionCheckpointPlugin, config: { anything: 1 } } as PluginEntry,
    ]);
    expect(given.registry.disabledEntries.names()).toEqual([]);
  });
});

/** 剪刀的預算從條目來——四態，同提醒器，但第 3 態落在 `false` 不是 `undefined`。 */
describe('剪刀的預算從條目來', () => {
  it('條目沒給 config 時拿到的是 schema 的預設，逐格等於那個常數', async () => {
    const { registry } = await loadPlugins([{ plugin: toolResultPrunerPlugin }]);
    expect(registry.services.get('toolResultPruning')).toEqual({ ...DEFAULT_TOOL_RESULT_PRUNE });
  });

  it('條目的壞預算在載入期就失敗，不是等到 fold', async () => {
    // 跨欄位規則住在 `assertToolResultPruneConfig`，條目的 `apply` 叫它。
    await expect(
      loadPlugins([
        { plugin: toolResultPrunerPlugin, config: { thresholdChars: 100, headChars: 100 } },
      ]),
    ).rejects.toThrow(/工具結果預算不成立/);
  });

  it('摘要關掉時，條目的壞預算照樣在載入期失敗', async () => {
    // 這一格那時不發生作用，但失敗點在 `apply`，比 fold 更早——所以「關掉時照樣驗」
    // 這條不變式在條目這條路上是**更強**的，不是更弱的。
    await expect(
      loadPlugins([
        { plugin: toolResultPrunerPlugin, config: { thresholdChars: 100, tailChars: 100 } },
      ]),
    ).rejects.toThrow(/工具結果預算不成立/);
  });

  it('組裝點明著傳的壞預算照樣當場拋，而且摘要關掉時也拋', async () => {
    // **條目這條路長出來之後，原本那條不變式不可以鬆掉。** `toolResultPruningDisposition`
    // 被挪到 `summarization === false` 那個早退**之後**的話，這一條會綠。
    await expect(
      fold([{ plugin: toolResultPrunerPlugin }], {
        summarization: false,
        toolResultPruning: { thresholdChars: 100, headChars: 100 },
      }),
    ).rejects.toThrow(/工具結果預算不成立/);
  });
});

/**
 * 摘要的設定從條目來——**四態，但「關掉」不是「沒有」**。
 *
 * 第 3 態發的是一顆同名空殼：基座無條件建一顆摘要器，同名取代是唯一消得掉它的辦法。
 * 所以這一組的驗收句是「**stack 裡是空殼，而且基座那顆沒回來**」，兩個半句各要一條——
 * 空殼的形狀在這裡釘，基座那顆沒回來在
 * [`summarization.test.ts`](../../../apps/harness/src/summarization.test.ts) 釘（那邊量的是
 * 模型有沒有被多叫一次）。只釘一邊的話：只看形狀，一個「空殼對但另有人補了一顆會動的」
 * 照樣綠；只看行為，一個「空殼畸形但剛好不動」也照樣綠。
 */
describe('摘要的設定從條目來', () => {
  const pick = (list: readonly unknown[]): unknown =>
    list.find((mw) => (mw as { name: string }).name === SUMMARIZATION_MIDDLEWARE_NAME);

  /** 不帶 `summarization` 的折——這樣才問得到後三態。 */
  async function foldBare(plugins: PluginEntry[], options: FoldOptions = {}) {
    const { registry } = await loadPlugins([
      fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('writer'))),
      ...plugins,
    ]);
    return foldRegistry(registry, {
      repeatReminder: false,
      observationPolicy: false,
      defaultBackend: fakeBackend('default'),
      ...options,
    });
  }

  /** root、宣告的 subagent 與 `general-purpose` 三疊。 */
  function stacks(params: {
    middleware: readonly unknown[];
    subagents: SubAgent[];
  }): readonly (readonly unknown[])[] {
    return [params.middleware, ...params.subagents.map((sub) => sub.middleware ?? [])];
  }

  it('第 4 態：誰都沒講話時是一顆真的摘要器，不是空殼', async () => {
    // **那 188 個手搭清單的呼叫點的護欄。** 把「沒有服務」當成關掉的話，它們會靜靜換成
    // 空殼——而空殼跟真貨同名，任何只比名字的斷言都看不出差別。
    const params = await foldBare([]);
    for (const stack of stacks(params)) {
      expect(pick(stack)).toBeDefined();
      expect(keysOf(pick(stack))).not.toEqual(RECORDED_SHELL_KEYS);
    }
  });

  it('第 2 態：條目在清單上時，設定從它來', async () => {
    const params = await foldBare([
      { plugin: summarizationPlugin, config: { trigger: [{ type: 'messages', value: 2 }] } },
    ]);
    for (const stack of stacks(params))
      expect(keysOf(pick(stack))).not.toEqual(RECORDED_SHELL_KEYS);
  });

  it('第 3 態：`disabled: true` 給三種 agent 各一顆同名空殼', async () => {
    // **這是卡上那句驗收的前半。** 射程要涵蓋 root、宣告的 subagent 與 fold 補的
    // `general-purpose`——基座是逐個 agent 建摘要器的，少發一處那一處就有真貨。
    const params = await foldBare([{ plugin: summarizationPlugin, disabled: true }]);
    expect(params.subagents.map((sub) => sub.name).sort()).toEqual(
      [GENERAL_PURPOSE_SUBAGENT.name, 'writer'].sort(),
    );
    for (const stack of stacks(params)) expect(keysOf(pick(stack))).toEqual(RECORDED_SHELL_KEYS);
  });

  it('第 1 態：組裝點明著講的贏過條目——傳 false 就是空殼', async () => {
    const params = await foldBare(
      [{ plugin: summarizationPlugin, config: { trigger: [{ type: 'messages', value: 2 }] } }],
      { summarization: false },
    );
    for (const stack of stacks(params)) expect(keysOf(pick(stack))).toEqual(RECORDED_SHELL_KEYS);
  });

  it('被關掉時不需要 default backend——空殼沒有歷史要寫', async () => {
    // **順序釘在這裡。** 把空殼那條早退挪到「沒 backend 就拋」的後面，這一條會炸。
    const params = await foldBare([{ plugin: summarizationPlugin, disabled: true }], {
      defaultBackend: undefined,
    });
    expect(keysOf(pick(params.middleware))).toEqual(RECORDED_SHELL_KEYS);
  });

  it('條目不在清單上、又沒給 default backend 時照樣拋', async () => {
    // 配對的另一半：上一條不可以順手把這條不變式一起鬆掉。
    const { registry } = await loadPlugins([fakePlugin('noop', () => {})]);
    expect(() =>
      foldRegistry(registry, { repeatReminder: false, observationPolicy: false }),
    ).toThrow(/default backend/);
  });

  it('條目沒給 config 時拿到的是 schema 的預設，逐格等於那個常數', async () => {
    const { registry } = await loadPlugins([{ plugin: summarizationPlugin }]);
    expect(registry.services.get('summarization')).toEqual({ ...DEFAULT_SUMMARIZATION });
  });

  it('條目的空 trigger 在載入期就失敗——那條規則留在 resolve 裡', async () => {
    await expect(
      loadPlugins([{ plugin: summarizationPlugin, config: { trigger: [] } }]),
    ).rejects.toThrow(/summarization\.trigger 是空陣列/);
  });

  it('條目的壞門檻型別在載入期就失敗，而且訊息指得出是哪一格', async () => {
    // **只斷言得到這麼多，而那是量出來的。** 今天擋它的是 schema 的 `z.enum`，但把那一格
    // 放寬成 `z.string()` 之後換成 `assertThreshold` 擋，載入一樣失敗、一樣指名 `trigger`
    // ——兩層對這個輸入是等價的，差別只有措辭。斷言寫到「是哪一層」就是在釘 zod 的訊息
    // 格式，不是在釘我們的行為。理由見 `summarizationConfigSchema` 的檔頭。
    await expect(
      loadPlugins([
        {
          plugin: summarizationPlugin,
          config: { trigger: [{ type: 'fraction', value: 0.5 }] },
        },
      ]),
    ).rejects.toThrow(/trigger/);
  });

  /**
   * 舊設定裡還寫著 `keep` 的，載入就要有看得懂的錯誤（#1374）：schema 若只是 strictObject 的「不認得的欄位」，
   * 讀的人看不出要改成什麼；靜靜忽略則更糟——以為保留量還是自己設的那個。
   */
  it('條目裡還寫著舊的 keep：載入期就失敗，訊息說得出要改成 retainRatio 或 retainTokens', async () => {
    const load = loadPlugins([
      { plugin: summarizationPlugin, config: { keep: { type: 'messages', value: 20 } } },
    ]);
    await expect(load).rejects.toThrow(/summarization\.keep/);
    await expect(load).rejects.toThrow(/retainRatio/);
    await expect(load).rejects.toThrow(/retainTokens/);
  });
});

/**
 * 「關掉」是逐條目的（#678，照 dsh：停用只讓那一列不 init，不影響別列）：有被關的同名列、**而且沒有開著的同名列**
 * 才算關掉。鍵仍是 `NexusPlugin.name`，所以一列被關掉的同名條目不能讓開著的那一列失效。
 */
describe('同名的一開一關：開著的那一列不被關掉', () => {
  const inStack = (stack: readonly unknown[], name: string): boolean =>
    stack.some((mw) => (mw as { name: string }).name === name);

  /** 一疊裡有沒有那一顆；先讀後改住在 `tools/execute` 裡，問行為。 */
  const has = (stack: readonly unknown[], name: string): Promise<boolean> =>
    name === OBSERVATION_POLICY_MIDDLEWARE_NAME
      ? observes(stack)
      : Promise.resolve(inStack(stack, name));

  /** 三種條目各一條：先讀後改、用量記錄器、耐久檢查點。 */
  const cases = [
    { label: '先讀後改', plugin: observationPolicyPlugin, mw: OBSERVATION_POLICY_MIDDLEWARE_NAME },
    { label: '用量記錄器', plugin: modelUsagePlugin, mw: MODEL_USAGE_MIDDLEWARE_NAME },
    {
      label: '耐久檢查點',
      plugin: sessionCheckpointPlugin,
      mw: SESSION_CHECKPOINT_MIDDLEWARE_NAME,
    },
  ] as const;

  for (const { label, plugin, mw } of cases) {
    it(`${label}：開著的列加一列被關掉的同名列，root 與每個子代理都還有它`, async () => {
      const { registry } = await loadPlugins([
        fakePlugin('team', (r) => void r.subagents.register(fakeSubAgent('one'))),
        { plugin },
        { plugin, id: 'again', disabled: true },
      ]);
      const params = foldRegistry(registry, {
        summarization: false,
        repeatReminder: false,
        defaultBackend: fakeBackend('default'),
      });
      expect(await has(params.middleware, mw)).toBe(true);
      expect(params.subagents.length).toBeGreaterThan(0);
      for (const subagent of params.subagents) {
        expect(await has(subagent.middleware ?? [], mw), subagent.name).toBe(true);
      }
    });
  }

  it('先關後開，順序不影響：被關的列排在前面也一樣', async () => {
    const { registry } = await loadPlugins([
      { plugin: modelUsagePlugin, id: 'off', disabled: true },
      { plugin: modelUsagePlugin },
    ]);
    const params = foldRegistry(registry, { summarization: false, observationPolicy: false });
    expect(inStack(params.middleware, MODEL_USAGE_MIDDLEWARE_NAME)).toBe(true);
  });

  it('無關的 plugin 剛好叫 `model-usage` 又被關掉：core 的用量記錄器還在', async () => {
    const { registry } = await loadPlugins([
      { plugin: modelUsagePlugin },
      { plugin: { name: 'model-usage', apply: () => {} }, disabled: true },
    ]);
    const params = foldRegistry(registry, { summarization: false, observationPolicy: false });
    expect(inStack(params.middleware, MODEL_USAGE_MIDDLEWARE_NAME)).toBe(true);
  });

  it('只有被關的那一列就真的沒有：不因為多了「開著」這一格而變', async () => {
    const { registry } = await loadPlugins([{ plugin: modelUsagePlugin, disabled: true }]);
    expect(registry.disabledEntries.has('model-usage')).toBe(true);
    const params = foldRegistry(registry, { summarization: false, observationPolicy: false });
    expect(inStack(params.middleware, MODEL_USAGE_MIDDLEWARE_NAME)).toBe(false);
  });

  it('逐列掉：同名的另一列 `apply` 拋錯掉了，開著的那一列不受影響', async () => {
    const { registry, dropped } = await loadPlugins(
      [
        { plugin: modelUsagePlugin },
        {
          plugin: {
            name: 'model-usage',
            apply: () => {
              throw new Error('apply 拋了');
            },
          },
          id: 'boom',
        },
      ],
      createRegistry(),
      { perEntry: true },
    );
    // 掉的那一列照 dsh 算沒掛、被標記了；但開著的那一列在，所以視圖不能說「關掉」。
    expect(dropped.map(({ origin }) => origin.id)).toEqual(['boom']);
    expect(registry.disabledEntries.names()).toEqual(['model-usage']);
    expect(registry.disabledEntries.has('model-usage')).toBe(false);
    const params = foldRegistry(registry, { summarization: false, observationPolicy: false });
    expect(inStack(params.middleware, MODEL_USAGE_MIDDLEWARE_NAME)).toBe(true);
  });
});

/**
 * **root 與每個子代理的 middleware 疊對齊**（#664 的通用斷言）。
 *
 * 新增一顆 core middleware 時，只補 root 那一份、子代理漏掉，上面那十三條全名單**不會紅**：
 * 子代理那六條比的是 `foldSubAgents` 的實際輸出對手寫的期望值，兩邊都沒動，照樣綠。
 * 這一條比的是**子代理那疊對 root 那疊**：把子代理專屬的名字拿掉之後，兩疊的名字序列要一樣。
 *
 * **三個集合寫死在這裡，不從 fold 匯入。** 從 fold 的表算期望值的話，表上一列寫錯，實作與期望會
 * 一起錯；寫死在測試裡，「只給 root」「只給子代理」要改就得在這裡明著改。
 *
 * **在所有選填槽位都在場的組裝上跑**：這個檔的入口預設把摘要器、觀測策略、提醒器關掉，沒有任何一條
 * 同時帶齊它們。少一格在場，那一格就沒被這條問到。
 */
describe('root 與每個子代理的 middleware 疊對齊', () => {
  /** 只給 root 的：插話只折進 root 的陣列（`FoldOptions.stepInbox`）。 */
  const ROOT_ONLY = new Set([STEP_INBOX_MIDDLEWARE_NAME]);
  /**
   * 只給子代理的：委派聲明、工具過濾（遮基座工具，每個子代理都一樣），以及子代理自己帶的
   * `spec.middleware`。
   */
  const SUBAGENT_ONLY = new Set([
    SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
    SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME,
    'subagent-own',
  ]);
  /** 逐個 agent 各建一份的：狀態在閉包裡，共用會串台。 */
  const FRESH_PER_AGENT = new Set([
    TOOL_BARRIER_MIDDLEWARE_NAME,
    TOOL_EXECUTE_MIDDLEWARE_NAME,
    SUMMARIZATION_MIDDLEWARE_NAME,
  ]);
  /**
   * 同名但是另一顆，子代理之間共用一顆：`tools/pre-execute` 的生產者，子代理那一份的外層 core 段帶工具過濾。
   * 前景子代理的核准閘門跟 root 同一顆（#328 第 1 項）；背景圖的 `policy-never` 那顆在編圖時換上，不在 fold 的產物裡。
   */
  const OTHER_INSTANCE = new Set<string>([TOOL_PRE_EXECUTE_MIDDLEWARE_NAME]);

  type Named = { name: string };
  const nameOf = (middleware: unknown): string => (middleware as Named).name;

  /** 每一個選填槽位都打開、每一種 plugin 位置都有、子代理自帶 middleware 的組裝。 */
  async function foldEverything() {
    const own = fakeMiddleware('subagent-own');
    const params = await fold(
      [
        fakePlugin('a', (r) => void r.middleware.use(fakeMiddleware('a'))),
        fakePlugin('b', (r) => void r.middleware.use(fakeMiddleware('b'), { prepend: true })),
        fakePlugin('c', (r) => void r.middleware.use(fakeMiddleware('c'), { last: true })),
        fakePlugin('team', (r) => {
          r.subagents.register({ ...fakeSubAgent('releaser'), middleware: [own] } as SubAgent);
          r.subagents.register(fakeSubAgent('auditor'));
        }),
      ],
      {
        observationPolicy: true,
        summarization: {},
        repeatReminder: {},
        defaultBackend: fakeBackend('default'),
        stepInbox: true,
        spillPolicy: {
          maxInlineTokens: 1000,
          store: { saveText: () => Promise.reject(new Error('這條測試不會存')) },
        },
        searchOverflow: { limits: { grepMaxMatches: 250, globMaxResults: 100 } },
        workspaceSearch: true,
        baseToolNames: gatedTools,
        subagentToolFilter: { deny: ['write_file'] },
        checkpointer: true,
        events: new EventBus(),
      },
    );
    return params;
  }

  it('前提：這個組裝真的把每一個選填槽位都打開了', async () => {
    const params = await foldEverything();
    expect(middlewareNames(params)).toEqual(
      expect.arrayContaining([
        STEP_INBOX_MIDDLEWARE_NAME,
        TOOL_POST_EXECUTE_MIDDLEWARE_NAME,
        TOOL_EXECUTE_MIDDLEWARE_NAME,
        SUMMARIZATION_MIDDLEWARE_NAME,
        REPEAT_REMINDER_MIDDLEWARE_NAME,
        MODEL_USAGE_MIDDLEWARE_NAME,
        SESSION_CHECKPOINT_MIDDLEWARE_NAME,
        READ_CONTINUATION_MIDDLEWARE_NAME,
        SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME,
        'a',
        'b',
        'c',
      ]),
    );
    // 三個子代理：fold 補的 general-purpose 加兩個註冊進來的。
    expect(params.subagents.map((subagent) => subagent.name)).toEqual([
      GENERAL_PURPOSE_SUBAGENT.name,
      'releaser',
      'auditor',
    ]);
  });

  it('子代理那疊去掉子代理專屬的名字，等於 root 那疊去掉只給 root 的名字——每個子代理都一樣', async () => {
    const params = await foldEverything();
    const rootNames = (params.middleware as unknown[])
      .map(nameOf)
      .filter((name) => !ROOT_ONLY.has(name));
    for (const subagent of params.subagents) {
      const subNames = ((subagent.middleware ?? []) as unknown[])
        .map(nameOf)
        .filter((name) => !SUBAGENT_ONLY.has(name));
      expect(subNames, subagent.name).toEqual(rootNames);
    }
  });

  it('只給 root 的不在任何子代理裡，只給子代理的每個子代理都有（自帶的只在自帶的那個）', async () => {
    const params = await foldEverything();
    for (const subagent of params.subagents) {
      const names = ((subagent.middleware ?? []) as unknown[]).map(nameOf);
      for (const only of ROOT_ONLY) expect(names, subagent.name).not.toContain(only);
      expect(names, subagent.name).toContain(SUBAGENT_DELEGATION_MIDDLEWARE_NAME);
      expect(names, subagent.name).toContain(SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME);
      expect(names.includes('subagent-own'), subagent.name).toBe(subagent.name === 'releaser');
    }
  });

  it('實例身分：共用的是同一顆，逐個建的與另一顆不是 root 那顆、子代理之間也不共用', async () => {
    const params = await foldEverything();
    const rootStack = (params.middleware as unknown[]).filter(
      (middleware) => !ROOT_ONLY.has(nameOf(middleware)),
    );
    const seen = new Map<string, unknown[]>();
    for (const subagent of params.subagents) {
      const subStack = ((subagent.middleware ?? []) as unknown[]).filter(
        (middleware) => !SUBAGENT_ONLY.has(nameOf(middleware)),
      );
      subStack.forEach((middleware, index) => {
        const name = nameOf(middleware);
        const rootMiddleware = rootStack[index];
        if (FRESH_PER_AGENT.has(name) || OTHER_INSTANCE.has(name)) {
          expect(middleware, `${subagent.name} 的 ${name}`).not.toBe(rootMiddleware);
          seen.set(name, [...(seen.get(name) ?? []), middleware]);
        } else {
          expect(middleware, `${subagent.name} 的 ${name}`).toBe(rootMiddleware);
        }
      });
    }
    // 逐個建的：三個子代理各一份，彼此不同。另一顆無狀態，一顆走遍每個子代理。
    for (const name of FRESH_PER_AGENT) {
      expect(new Set(seen.get(name)).size, name).toBe(params.subagents.length);
    }
    for (const name of OTHER_INSTANCE) {
      expect(new Set(seen.get(name)).size, name).toBe(1);
    }
  });
});

describe('子代理定義的 model／maxTurns／reasoningEffort（#328 第 3 項）', () => {
  const controller = () =>
    new ModelSelectionController({ defaultRoute: { model: 'm' }, instanceFor: () => undefined });
  const worker = (extra: Record<string, unknown>) =>
    fakePlugin('host', (r) => void r.subagents.register({ ...fakeSubAgent('worker'), ...extra }));
  const stackOf = (params: { subagents: SubAgent[] }, name: string) =>
    middlewareNames({
      middleware: [...(params.subagents.find((sub) => sub.name === name)?.middleware ?? [])],
    });

  it('有控制器：每個子代理（含 general-purpose）都有跟隨那顆，root 是換模型那顆而不是跟隨', async () => {
    const params = await fold([worker({})], { modelSelection: controller() });
    expect(stackOf(params, 'worker')).toContain(SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME);
    expect(stackOf(params, GENERAL_PURPOSE_SUBAGENT.name)).toContain(
      SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
    );
    expect(middlewareNames(params)).toContain(MODEL_SELECTION_MIDDLEWARE_NAME);
    expect(middlewareNames(params)).not.toContain(SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME);
    expect(stackOf(params, 'worker')).not.toContain(MODEL_SELECTION_MIDDLEWARE_NAME);
  });

  it('沒有控制器：兩顆都不折（沒開選模型的組裝與今天逐位相同）', async () => {
    const params = await fold([worker({})]);
    expect(stackOf(params, 'worker')).not.toContain(SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME);
    expect(middlewareNames(params)).not.toContain(MODEL_SELECTION_MIDDLEWARE_NAME);
  });

  it('字串 model、maxTurns、reasoningEffort 不交給基座：基座看到的規格沒有這三格', async () => {
    const params = await fold([worker({ model: 'cheap', maxTurns: 3, reasoningEffort: 'off' })], {
      modelSelection: controller(),
    });
    const handed = params.subagents.find((sub) => sub.name === 'worker') as unknown as Record<
      string,
      unknown
    >;
    expect('model' in handed).toBe(false);
    expect('maxTurns' in handed).toBe(false);
    expect('reasoningEffort' in handed).toBe(false);
  });

  it('給實例的 model 原樣留給基座', async () => {
    const instance = { invoke: () => 0 };
    const params = await fold([worker({ model: instance })], { modelSelection: controller() });
    expect(
      (params.subagents.find((sub) => sub.name === 'worker') as { model?: unknown }).model,
    ).toBe(instance);
  });

  it('maxTurns 只折進給了它的那個子代理，root 與別的子代理沒有', async () => {
    const plugins = [
      worker({ maxTurns: 3 }),
      fakePlugin('other', (r) => void r.subagents.register(fakeSubAgent('other'))),
    ];
    const params = await fold(plugins);
    expect(stackOf(params, 'worker')).toContain('ModelCallLimitMiddleware');
    expect(stackOf(params, 'other')).not.toContain('ModelCallLimitMiddleware');
    expect(middlewareNames(params)).not.toContain('ModelCallLimitMiddleware');
  });

  it('釘住的值進跟隨那顆：兩個子代理各用各的，不共用一份', async () => {
    const plugins = [
      worker({ model: 'cheap' }),
      fakePlugin('other', (r) => void r.subagents.register(fakeSubAgent('other'))),
    ];
    const params = await fold(plugins, { modelSelection: controller() });
    const pick = (name: string) =>
      (params.subagents.find((sub) => sub.name === name)?.middleware ?? []).find(
        (mw) => (mw as { name: string }).name === SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
      );
    expect(pick('worker')).toBeDefined();
    expect(pick('worker')).not.toBe(pick('other'));
  });
});
