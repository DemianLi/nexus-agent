/**
 * 模型逐次替子代理挑模型的**解析與探索**：純函式，不碰工具、不碰 host。
 *
 * 規則：
 *
 * - **都沒給＝走基線**（定義釘的，沒釘就是主對話此刻的選擇，見 {@link DelegationBaseline}），不查政策。
 * - **只要給了任何一格，有效路由就必須在授權清單裡**——包括只給 `reasoning_effort` 的時候（有效路由是基線的模型：定義釘的，沒釘就是主對話此刻那顆），政策查的是「有效路由」，不是「有沒有給 model」。
 * - **換了路由卻沒給推理等級＝用新模型的預設**；給了就必須是那顆型錄條目宣告過的名字。
 *
 * ## 範圍（照 docs/internals/plugin-contract.md〈偏離〉 登記）
 *
 * - **沒有 `provider`**：我們只有一個端點，路由就是型錄 id。
 * - **推理等級就是型錄宣告過的那幾級**：`off` 以外的等級宣告得出來就送得出去（型錄載入時擋掉送不出去的，見 `@nexus/model` 的 `live/catalog.ts`），
 *   `off` 沒有 chat template 參數時什麼都不送。`default` 等於沒給：送那顆的 `defaultEffort`，
 *   沒寫就什麼都不送；解析時就丟掉，讓圖快取鍵不因為「寫了 default」多出一張一樣的圖。模型宣告了任何等級就收，不必宣告 `default` 本身。
 * - **`list_subagent_models` 兩層**：無參數列授權清單；帶 `model` 看那顆的推理等級。
 *
 * @module
 */

import type { ModelChoice } from './background-subagents.js';
import { declaredEfforts, findModelEntry } from '@nexus/model';
import type { ModelEntry } from '@nexus/model';

/** 這個會話的選模型設定：授權清單、root 的模型、型錄。 */
export interface ModelSelectionConfig {
  /** 授權清單（型錄 id），來自日誌上記著的政策。 */
  readonly allowedModels: readonly string[];
  /** 部署預設那顆（型錄 id）：沒有 {@link DelegationBaseline} 時基線就是它；解出來等於它又沒有額外推理設定，等於沿用預設實例。 */
  readonly rootModelId: string;
  /** 型錄（`live-model` 的 `models`）。 */
  readonly catalog: readonly ModelEntry[];
}

/** 模型在 `subagent` 工具上填的兩格。 */
export interface ModelSelectionRequest {
  readonly model?: string;
  readonly reasoning_effort?: string;
}

/**
 * 一次委派的**基線**：沒有模型自己的要求時這個子代理會走哪條路由。
 *
 * 合併**越後面越近**：
 * 父代理當下的選擇 → 定義釘的（`pin`）→ 模型這次要求的（`request`）。
 */
export interface DelegationBaseline {
  /** 父代理**此刻**的路由（選過就是選的那個，沒選過是最近一次請求走的，再沒有是部署預設）。 */
  readonly parent: { readonly model: string; readonly effort?: string };
  /** 部署預設的模型 id：解出來就是它、又沒有額外推理設定時，等於沿用預設實例，不另建。 */
  readonly defaultModelId: string;
  /** 定義釘的兩格（`NexusSubAgent.model`／`reasoningEffort`）；沒有定義釘東西就省略。 */
  readonly pin?: { readonly model?: string; readonly reasoningEffort?: string };
}

/**
 * 沒有模型要求時的有效路由；有要求時疊上去。**純函式**：
 *
 * - 基線模型＝定義釘的 ?? 父代理當下的。
 * - 基線強度＝定義釘的；沒釘強度、而基線模型就是父代理的那顆，沿用父代理的強度；其餘用新模型的預設。
 * - 要求給了模型且**換了路由**、又沒給強度：定義釘的強度丟掉，用新模型的預設。
 * - 要求給了強度：蓋過一切。`default` 是明著要預設，不是沒給。
 */
export function effectiveRoute(
  baseline: DelegationBaseline,
  request: ModelSelectionRequest,
): { readonly model: string; readonly effort?: string } {
  const pinModel = baseline.pin?.model;
  const baselineModel = pinModel ?? baseline.parent.model;
  const inheritsParentEffort = pinModel === undefined || pinModel === baseline.parent.model;
  const baselineEffort =
    baseline.pin?.reasoningEffort ?? (inheritsParentEffort ? baseline.parent.effort : undefined);
  const model = request.model ?? baselineModel;
  const routeChanged = request.model !== undefined && request.model !== baselineModel;
  const effort =
    request.reasoning_effort !== undefined
      ? request.reasoning_effort
      : routeChanged
        ? undefined
        : baselineEffort;
  return { model, ...(effort !== undefined && effort !== 'default' && { effort }) };
}

/** 路由是不是部署預設那顆、又沒有額外推理設定（是＝沿用預設實例）。 */
function isDefaultRoute(
  route: { readonly model: string; readonly effort?: string },
  baseline: DelegationBaseline,
): boolean {
  return route.model === baseline.defaultModelId && route.effort === undefined;
}

/**
 * 模型沒有要求（沒開選模型、或這次沒給）時，這個子代理要用的選擇：定義釘的，沒釘就是父代理**此刻**的。
 * 背景子代理在委派那一刻取這一次、之後固定。
 *
 * @returns `undefined`＝沿用預設實例。
 */
export function baselineChoice(baseline: DelegationBaseline): ModelChoice | undefined {
  const route = effectiveRoute(baseline, {});
  return isDefaultRoute(route, baseline)
    ? undefined
    : { model: route.model, ...(route.effort !== undefined && { effort: route.effort }) };
}

export type ModelSelectionOutcome =
  | { readonly ok: true; readonly choice: ModelChoice | undefined }
  | { readonly ok: false; readonly error: string };

/** 授權清單講給模型聽。 */
function allowedList(config: ModelSelectionConfig): string {
  return config.allowedModels.map((id) => `"${id}"`).join('、');
}

/**
 * 把模型填的兩格解成要交給 host 的選擇。
 *
 * @returns `choice` 是 `undefined`＝沿用預設實例（解出來是部署預設那顆、又沒有額外推理設定）；失敗的 `error` 是講給模型聽的，
 *   讓它能自己改正（含授權清單）。
 */
export function resolveModelSelection(
  config: ModelSelectionConfig,
  request: ModelSelectionRequest,
  /** 省略＝沒有定義釘的、父代理就是部署預設。 */
  baseline: DelegationBaseline = {
    parent: { model: config.rootModelId },
    defaultModelId: config.rootModelId,
  },
): ModelSelectionOutcome {
  const { model, reasoning_effort: effort } = request;
  // 都沒給＝不查政策：走基線，定義釘的與父代理當下的都不受清單管。
  if (model === undefined && effort === undefined) {
    return { ok: true, choice: baselineChoice(baseline) };
  }
  if (model === '') return { ok: false, error: '`model` 不能是空字串' };
  if (effort === '') return { ok: false, error: '`reasoning_effort` 不能是空字串' };

  // 有效路由：定義釘的 ?? 父代理當下的，疊上模型這次要的。**政策查的是它**（只給強度時，
  // 有效模型是定義釘的或父代理的那顆，也要在清單裡）。
  const route = effectiveRoute(baseline, request);
  const effective = route.model;
  if (!config.allowedModels.includes(effective)) {
    return {
      ok: false,
      error:
        `模型 "${effective}" 不在這個會話授權的清單裡（可選：${allowedList(config)}）；` +
        '用 list_subagent_models 看有哪些',
    };
  }
  const entry = findModelEntry(config.catalog, effective);
  if (entry === undefined) {
    return { ok: false, error: `型錄裡沒有模型 "${effective}"，不能指定給子代理` };
  }

  let resolvedEffort: string | undefined;
  if (effort !== undefined) {
    const declared = declaredEfforts(entry);
    if (declared.length === 0) {
      return {
        ok: false,
        error: `模型 "${effective}" 沒有宣告可選的推理等級，不能指定 reasoning_effort`,
      };
    }
    if (effort !== 'default' && !declared.includes(effort)) {
      return {
        ok: false,
        error: `模型 "${effective}" 沒有推理等級 "${effort}"（宣告過的：${declared.join('、')}）`,
      };
    }
    // `default` 等於沒給（送那顆的 `defaultEffort`，沒寫就什麼都不送）。
    if (effort !== 'default') resolvedEffort = effort;
  }

  // 模型這次給了強度＝驗過的那個（`default` 解成沒有）；沒給＝有效路由上合併出來的（定義釘的或父代理沿用的）。
  const finalEffort = effort !== undefined ? resolvedEffort : route.effort;
  // 解出來就是部署預設那顆、沒有額外推理設定：等於沿用預設實例，不為它另建一個。
  if (effective === baseline.defaultModelId && finalEffort === undefined) {
    return { ok: true, choice: undefined };
  }
  return {
    ok: true,
    choice: { model: effective, ...(finalEffort !== undefined && { effort: finalEffort }) },
  };
}

/**
 * `list_subagent_models` 的輸出：無參數列授權清單；帶 `model` 看那顆能指定的推理等級：宣告過的，模型宣告了任何等級時另加 `default`；沒宣告等級就沒有。
 * 授權在前：不在清單裡的 id 一律拒絕，不透露型錄裡有沒有它。
 *
 * @throws 帶的 `model` 不在授權清單裡（訊息講給模型聽）。
 */
export function describeSubagentModels(
  config: ModelSelectionConfig,
  request: { readonly model?: string },
  /** 主對話**此刻**用的模型；省略＝部署預設。清單裡標的就是它。 */
  currentModelId: string = config.rootModelId,
): string {
  if (request.model === undefined) {
    return config.allowedModels
      .map((id) => (id === currentModelId ? `${id}（主對話目前用的）` : id))
      .join('\n');
  }
  if (request.model === '') throw new Error('`model` 不能是空字串');
  if (!config.allowedModels.includes(request.model)) {
    throw new Error(
      `模型 "${request.model}" 不在這個會話授權的清單裡（可選：${allowedList(config)}）`,
    );
  }
  const entry = findModelEntry(config.catalog, request.model);
  const declared = entry === undefined ? [] : declaredEfforts(entry);
  const efforts = declared.length === 0 ? [] : [...new Set([...declared, 'default'])];
  return (
    `${request.model}\nReasoning efforts:\n` +
    (efforts.length === 0 ? '(no advertised reasoning efforts)' : efforts.join('\n'))
  );
}
