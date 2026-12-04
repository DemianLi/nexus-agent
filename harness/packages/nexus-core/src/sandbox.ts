/**
 * 沙箱模式的**詞彙，加上 fence 與政策之間的合約**。域分住兩個套件：那道 fence 是
 * `@nexus/harness` 的 `contained-backend.ts`，那顆會被切的格子是
 * `@nexus/plugin-sandbox-policy` 的 `SandboxModeController`。
 *
 * ## 為什麼詞彙非搬到 core 不可
 *
 * 同 {@link ./commands.ts | CommandDefinition} 與 {@link ./goal.ts | GoalChangeMeta} 那一條：
 * **事件酬載要帶的型別得是 `@nexus/core` 與 plugin 兩邊都 import 得到的**（`sandbox/mode`
 * 現在由 `@nexus/plugin-sandbox-policy` 用宣告合併補進 {@link ./session-log.ts | SessionEventMap}，
 * [#679](https://github.com/DemianLi/nexus-agent/issues/679) 第 4 步）。`sandbox/mode` 這一顆要帶的是模式本身，所以模式的聯集
 * 也得在 core——留在 harness 的話，酬載只能寫成 `string`，於是「哪三個字串合法」在寫入端與讀取端各有一份，
 * **而分岔的樣子是日誌裡出現一個沒有人認得的模式名，沒有任何測試會紅**。
 *
 * ## 名字為什麼不叫 `ContainmentMode`
 *
 * core 已經有一個 {@link ./containment.ts | containment}，它講的是**工具拋錯不要炸掉整場
 * run**——完全另一件事。兩個東西同名同一個套件裡，讀的人只能靠 import 路徑分辨。
 * 這裡改用 dsh 自己的字（`SandboxMode`，`packages/sandbox/sandbox-policy/src/index.ts`），
 * 而 `--sandbox` 這個旗標名本來就已經是這個字了。
 *
 * ## 工具路徑對到工作區磁碟的那條規則也在這裡
 *
 * {@link virtualPathOf} 與 {@link hostPathOf}：那道 fence 的位址空間（`virtualMode: true`，`/` 就是
 * 工作區根）是它跟所有「事後要把模型給的路徑變回一個檔」的讀者之間的合約，讀者分住好幾個套件，
 * 理由同上一節。見 {@link virtualPathOf} 的說明。
 *
 * @module
 */

import { join, posix } from 'node:path';

import type { SessionEvent } from './session-log.js';

/**
 * 檔案效果政策：這個組裝的檔案工具**改得動哪裡**。
 *
 * 三格照 dsh 的 `SandboxMode`。要注意它管的是**寫得到哪裡**，不是**要不要問人**——後者
 * 是另一顆旋鈕（{@link ./fold.ts | ApprovalPolicy}）。兩顆各自獨立，dsh 用具名 preset 把
 * 它們捆起來給人選；我們今天只切得動前者，理由見 `@nexus/plugin-sandbox-policy` 的 `sandbox-mode.ts`。
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * 三個模式的完整清單。**宣告順序沒有語義**——它只用來驗證外面來的字串（旗標、`/sandbox`
 * 的引數、將來的設定檔）。照 dsh 的 `SANDBOX_MODES` 存在的理由：型別擋不住執行期字串。
 */
export const SANDBOX_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];

/**
 * 一個外面來的字串是不是認得的模式。
 *
 * @param raw - 未經檢查的字串。
 * @returns 是的話 narrow 成 {@link SandboxMode}。
 */
export function isSandboxMode(raw: string): raw is SandboxMode {
  return (SANDBOX_MODES as readonly string[]).includes(raw);
}

/**
 * 一份日誌上**最後一顆** `sandbox/mode` 記的那一格，一顆都沒有時是 `undefined`。
 *
 * 續接（[#251](https://github.com/DemianLi/nexus-agent/issues/251) 的門 A）拿它當起始那一格：
 * `sandbox/mode` 每一筆帶整個值，所以最後一顆就是答案，不必折疊。`undefined` 是那一次跑
 * 沒有 fence——沒給 `--workspace` 就一顆都不寫（見 `SessionEventMap['sandbox/mode']`），
 * 續接那一次照常從預設起算。宿主與 `@nexus/plugin-sandbox-policy`（經 `@nexus/session`）讀的是這一份。
 *
 * @param events - 讀回來的那一份日誌。
 * @returns 最後一顆記的模式，或 `undefined`。
 */
export function recordedSandboxMode(events: readonly SessionEvent[]): SandboxMode | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.type === 'sandbox/mode') return event.data.mode;
  }
  return undefined;
}

/**
 * 「這次組裝有工作區」的能力名。宣告它的是 `@nexus/plugin-sandbox-policy`——那顆只在給了
 * `--workspace`、有圍堵的時候才掛，所以它在不在就是工作區在不在。
 *
 * **要它是因為 backend 在不在答不了這一題**：沒有工作區時組裝點照樣墊一顆 `StateBackend`
 * （`harness/apps/harness/src/agent-factory.ts`），`fs` 服務的 `backend()` 照樣有值。dsh 對應的判準是會話 header
 * 的 `cwd`（`tool-present` 的 `present requires a workspace`）；我們的 header `cwd` 記的是行程的工作目錄，
 * 不是工作區根，所以不能照抄。第一個讀方是 `@nexus/plugin-present`（[#441](https://github.com/DemianLi/nexus-agent/issues/441)）。
 */
export const WORKSPACE_CAPABILITY = 'workspace';

/**
 * 工作區根這個 host 服務的名字（[#669](https://github.com/DemianLi/nexus-agent/issues/669) 第 4 步）。值是 `--workspace`
 * 解析過的絕對路徑，**沒有工作區就不提供**（`services.get()` 回 `undefined`）。
 *
 * 要它是因為「有沒有工作區、根在哪」原本只有組裝點知道，要用的 plugin 只能靠組裝點把根塞進自己的 `Config`
 * （`workspace-changes` 的 `root`）——那一列就進不了出貨清單。照 dsh：dsh 的 `eligible` 看會話 header 的 `cwd`
 * （`packages/deliverables/workspace-changes/src/index.ts:58-61`，`ddefc45`），沒有 `cwd` 就不合格、什麼都不做；
 * 我們的 header `cwd` 記的是行程目錄不是工作區根（見 {@link WORKSPACE_CAPABILITY}），所以退到最接近的實作：
 * 由組裝點經 host 服務交一格根，**不合格由服務缺席表達**。與 {@link WORKSPACE_CAPABILITY} 的分工：那一個答「有沒有」、
 * 在 plugin 的 `apply` 之後才知道；這一個答「在哪」、組裝點最前面就提供，`apply` 當下讀得到。
 */
export const WORKSPACE_ROOT_SERVICE = 'workspaceRoot';

/**
 * **唯讀共用參考區**這個 host 服務的名字（[#1775](https://github.com/DemianLi/nexus-agent/issues/1775)）。值是模型位址空間裡的前綴
 * （例如 `/shared`，不是主機路徑），**只有這條 thread 有私有可寫根、`--workspace` 退成唯讀共用區時才提供**；舊 thread 的可寫根本來就是
 * 共用區，不提供、也不再另掛。
 *
 * 要它是因為四個讀方各自需要知道「這條 thread 有沒有共用區、在哪個前綴」：`fs` 把手（併進 `offWorkspacePrefixes()`，讓 `present` 拒掉）、
 * `agent-instructions`（部署方放在 `--workspace` 的指示檔從這裡讀）、`sandbox-policy`（政策句多講一句「共用參考區在 …，唯讀」）、
 * fold 的技能來源（換到共用區底下，#1928）。
 * 照 {@link WORKSPACE_ROOT_SERVICE} 的做法：組裝點最前面交一格，缺席表達「沒有」。
 */
export const SHARED_WORKSPACE_SERVICE = 'sharedWorkspace';

/**
 * 把模型給檔案工具的路徑換成工作區位址空間裡的絕對路徑：補前導 `/`、正規化、去尾斜線。
 *
 * **為什麼有這一份。** 這條規則的主人是基座 `FilesystemBackend` 在 `virtualMode` 下的 `resolvePath`
 * （`ContainedFilesystemBackend` 把 `virtualMode` 釘成 true，`harness/apps/harness/src/contained-backend.ts`），
 * 而它是 private，外面問不到。dsh 的 present 是問規則的主人（經 fs 服務的 `resolve`）；我們問不到，
 * 只能照抄，所以**只抄一份，就是這裡**。事後要把模型給的原字串變回一個檔的人都走這裡：present 的
 * 存在檢查、交付讀檔路由（`harness/apps/harness/src/deliverable-files.ts`）、workspace-changes 的擷取
 * （經 {@link hostPathOf}）。事件裡存的是原字串，正規化的結果不落庫，各寫一次的下場是有一天只有一邊對。
 *
 * **`..` 夾回根，不拋**：`posix.normalize` 在補了前導 `/` 之後吃掉 `..`，所以結果不可能爬出根。這跟
 * 基座不同：基座對含 `..` 子字串的路徑一律拋（連 `a..b.md` 這種檔名都算），所以同一個字串交給
 * `read_file` 會被拒、交給這裡會落在根底下。讀者拿它查「模型宣告的那個檔」，夾回根可能讓它對到根底下
 * 另一個檔（`a/../b.md` 對到的是 `/b.md`，那個檔在就認），但出不了界。**基座「拒 `..`」的那幾處副本**（`contained-backend.ts` 裡照抄 `resolvePath` 的內聯）
 * **不併進來**：併進來就是把拒改成夾，是行為變更。
 *
 * 跟真 backend 對不對得上，由 `harness/apps/harness/src/virtual-path.test.ts` 用真的
 * `ContainedFilesystemBackend` 寫檔來釘（core 不能相依 harness，所以絆索放不到這一檔旁邊）。
 *
 * @param path - 模型給的路徑，相對路徑以工作區根為起點。
 * @returns 正規化之後、不帶尾斜線的虛擬路徑；工作區根本身是 `/`。
 */
export function virtualPathOf(path: string): string {
  const normalized = posix.normalize(path.startsWith('/') ? path : `/${path}`);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/**
 * `path` 是不是某個路由前綴本身或在它底下（[#2082](https://github.com/DemianLi/nexus-agent/issues/2082)）。前綴的結尾斜線不算數，
 * 比的是整段：`/large_tool_results_x/a.md` **不**在 `/large_tool_results/` 底下。`path` 原樣比，不正規化：要先正規化的自己過 {@link virtualPathOf}。
 *
 * 技能來源在新 thread 接不接到共用區底下（`threadSkillSources`）、舊 thread 的守衛擋哪幾個技能目錄、技能清單在圖外讀不讀得到、
 * present 認不認某個檔在工作區外，都問這一條。前兩個必須算出同一組（`harness/apps/harness/src/shared-reserved-writes.test.ts` 釘）：
 * 分成兩份寫的話，一邊改了另一邊不會報錯，守衛就靜靜漏擋或多擋一個技能目錄。
 *
 * @param path - 虛擬路徑。
 * @param prefixes - 路由前綴，有沒有結尾斜線都行。
 * @returns 在其中任何一個底下就是真。
 */
export function isUnderAnyPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => {
    const base = prefix.replace(/\/+$/u, '');
    return path === base || path.startsWith(`${base}/`);
  });
}

/**
 * 模型給檔案工具的路徑，對到工作區根底下的主機路徑。規則見 {@link virtualPathOf}：`/a.md` 與 `a.md`
 * 都是根底下的 `a.md`，`..` 夾回根之內。**主機絕對路徑不會被認出來**：`/<根>/a.md` 是根底下的
 * 一條子路徑，跟 backend 一樣（sandbox-policy 檔頭「沒選的另一條路」講的就是這件事）。
 *
 * @param root - 工作區根的主機路徑。
 * @param path - 模型給的路徑。
 * @returns 磁碟上的路徑；`path` 是根本身時就是 `root`。
 */
export function hostPathOf(root: string, path: string): string {
  return join(root, ...virtualPathOf(path).split('/'));
}

/**
 * ## 升級協定為什麼也在這裡
 *
 * 下面四個型別（{@link SandboxModeSource}、{@link SandboxGrant}、{@link SandboxDenial}、
 * {@link SandboxGrantLedger}）是**那道 fence 與那顆會被切的格子之間的合約**：fence 住在
 * `@nexus/harness` 的 `contained-backend.ts`，格子住在 `@nexus/plugin-sandbox-policy` 的
 * `SandboxModeController`。兩邊分屬不同套件，合約就不能住在其中一邊。
 *
 * 這是 dsh 的分法，不是我們的發明：它的基底套件 `@deepseek-ai/dsh-sandbox` 出的就是
 * 詞彙**加上升級協定**（`packages/sandbox/sandbox/src/index.ts:20` 把 `escalation.ts` 的
 * `EscalationApproval` / `EscalationApprover` / `EscalationOutcome` / `EscalationRequest`
 * 一起轉出去，SHA `6b1808f`），而 `sandbox-policy` 與執行端的 `sandbox-local` 各自依賴它。
 *
 * **產生的那句話不在這裡**：`GRANT_MISMATCH_NOTE` 是 fence 自己講的措辭，只有它會產生，
 * 所以留在 `contained-backend.ts`。搬進來的是合約，不是輸出。
 */

/**
 * 圍堵強度的來源——**每一次變更呼叫問一次**，不是建構期釘死的一個值。
 *
 * ## 為什麼是函式而不是一個欄位
 *
 * 照 dsh：模式是**逐次呼叫從統一歸屬位置解析**的，不是提供方身上的一個固定值
 * （`references/deepseek-harness/packages/sandbox/sandbox/src/index.ts` 的 `SandboxPolicy`
 * 檔頭逐字寫著「carried PER CALL, not fixed on the provider」，理由是同一瞬間兩個消費者
 * 可以在不同政策底下跑）。釘死在建構子上的話，「換一格」就只能重建整個 backend——而
 * backend 是**每個檔案工具共用的那一份**（`write_file` 與經 `fs` 服務拿它的 `submit_record`，#694：
 * 建兩個會讓兩個工具寫到兩個地方，而且兩邊都成功、一條測試都不會紅）。
 *
 * ## 偏離登記
 *
 * dsh 把解析出來的 `SandboxPolicy` **當參數傳進那一次變更**，所以「檢查的」與「執行的」
 * 是同一顆值，連傳遞都不必經過共享狀態。我們傳不了：`BackendProtocolV2` 的
 * `write`／`edit`／`delete`／`uploadFiles` 簽章是基座定的，多不出一格。**退到「backend 自己
 * 去問一顆外面的來源」**——所以解析點在 fence 裡而不是在呼叫端。
 *
 * 代價是一次呼叫內部有 `await`（realpath、canonicalize），來源在那之間變了就會出現撕裂讀。
 * 因此 `checkedPath()` **在最上面解析一次**，整個判斷與拒絕訊息都用那一顆——這正是 dsh
 * 「一次呼叫一份政策」那條規矩在我們這個形狀底下的寫法。
 */
export type SandboxModeSource = () => SandboxMode;

/**
 * 一顆核准過的升級：**只蓋一個目標、只蓋一次**。
 *
 * ## 為什麼一定要綁目標
 *
 * dsh 的升級欄位騎在**那一次寫入**身上，核准來的模式直接蓋到那一次呼叫
 * （`references/deepseek-harness/packages/fs/tool-fs/src/sandbox.ts` 的 `resolvePolicy`），
 * 所以「一次核准蓋這一次呼叫」由編排順便保證。我們的升級是另一顆工具
 * （[#238](https://github.com/DemianLi/nexus-agent/issues/238) 的甲），請求與重試是**兩顆
 * 呼叫**，中間隔著這顆 grant。
 *
 * 不綁目標的話，**第一個被擋下的變更就會吃掉它——而那可能根本不是模型**：基座的摘要器
 * offload 對話歷史時第一次走 `write`、fallback 走 `edit`（`deepagents@1.13.1`，
 * `dist/langsmith-Ck9t7AGW.cjs` 的 `offloadToBackend`），在 `read-only` 之下它一樣會被擋。
 * 綁住 canonical 目標之後，那條路從結構上就碰不到這顆 grant；對不上的方向是**不認領**，
 * 也就是照常被擋——fail-closed。
 *
 * 附帶的好處是核准卡上看得到是哪一個檔。dsh 的人本來就看得到（欄位騎在那次寫入上），
 * 所以這一格不是新的偏離，是「兩顆呼叫」那條已登記的偏離把該付的價付清。
 *
 * ## 為什麼也綁被擋下的那一次
 *
 * 只綁目標的話，人核准的與實際執行的可以是兩份內容：升級卡上只有檔名與理由，重試寫什麼
 * 都會被放行，而 `write_file`／`edit_file` 的重試**一張卡都沒有**。dsh 不必比對——核准的那顆
 * 就是會執行的那顆（欄位騎在重試上，卡片靠 `callId` 貼在它身上）。我們拆成兩顆呼叫，所以把
 * 「被擋下的那一次」整個綁進來（[#254](https://github.com/DemianLi/nexus-agent/issues/254)）：
 * 操作、canonical 目標、內容摘要都對得上才認領。這是上面那筆價的另一半。
 *
 * 對不上的方向照舊是不認領、照常被擋；**但不消費**，模型照指引原樣重試還拿得到它。代價是
 * 模型修正內容之後要重新升級。
 *
 * 比的是**送進 fence 的那一份**，不是工具參數：`submit_record` 送進來的是 append 之後的整份
 * CSV，所以同一筆紀錄在檔案中途被改過時也對不上，要重新升級——fail-closed 的方向。
 */
export interface SandboxGrant {
  /** 核准來的模式，**只套用在消費它的那一次變更上**。 */
  readonly mode: SandboxMode;
  /** 模型指名的虛擬路徑。比對時兩邊都 canonicalize：經 symlink 的別名對得上，`..` 與 `~` 一律對不上。 */
  readonly target: string;
  /**
   * 發 grant 那一刻最近一次被擋下的變更。那時候沒有被擋過就是 `undefined`，這顆 grant
   * 就認領不到任何變更。
   */
  readonly denied: SandboxDenial | undefined;
}

/**
 * fence 擋下的一次變更，**只留比對要用的東西**。
 *
 * 留摘要不留原文：這一格住在記憶體裡、只拿來比「重試是不是同一次」，用不到內容本身。
 */
export interface SandboxDenial {
  /** canonicalize 之後的絕對路徑。 */
  readonly target: string;
  /**
   * 操作名連同這一次的參數（`write` 的內容；`edit` 的舊字串、新字串與是否全部取代）的
   * sha256。**操作名在摘要裡**，所以同一個檔上被擋的 `write` 與 `delete` 不會是同一次。
   */
  readonly digest: string;
}

/**
 * fence 向外面認領 grant 的介面。`SandboxModeController` 就是它的實作。
 *
 * **`escalationHint` 在場就等於「這個組裝有升級工具，而且這一刻升得上去」**——前一半是掛上工具的那一步寫進去的
 * 同一個事實，後一半看這一刻的模式，所以 fence 不會對一個沒有那顆工具、或這一刻沒有格子可升的模型講「可以升級」。
 */
export interface SandboxGrantLedger {
  /** 被擋下時接在拒絕後面的升級指引；這個組裝沒有升級工具、或這一刻沒有格子升得到時為 `undefined`。 */
  readonly escalationHint: string | undefined;
  /** 現在待消費的那一顆。**只看，不消費。** */
  peekGrant(): SandboxGrant | undefined;
  /**
   * 消費**這一顆**。
   * @param grant - 先前 {@link SandboxGrantLedger.peekGrant} 看到的那一顆。
   * @returns 它還是待消費的那一顆時為真；已經被別人消費、或被新的一顆換掉時為假。
   */
  takeGrant(grant: SandboxGrant): boolean;
  /**
   * 記下被擋下的這一次。**一次只留最近的一顆**：升級工具發 grant 時綁的就是它。
   * @param denial - 這一次被擋下的變更。
   */
  recordDenial(denial: SandboxDenial): void;
}
