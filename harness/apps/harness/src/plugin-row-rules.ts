/**
 * 出貨清單每一列受什麼規則管，以列 id 為鍵（[#3349](https://github.com/DemianLi/nexus-agent/issues/3349)）。
 * 鍵有三種：列 id、清單上的 `name:`（`specifier`）、插件物件的 `name`（`pluginName`）；`agent-default-model`、`cli-script`
 * 兩列的 specifier 與插件名不同。表上沒有的列（使用者自己插進來的）：能不能關看 specifier，是不是起動期讀看插件名，
 * 其餘當 `next-thread`，不在必掛名單上。
 *
 * **不在這張表上的三處條件要求**：
 * - `assembly-root.ts` 的 `assertPersistenceFlags`：給了 `--resume` 或 `--session-log` 時 `session-persistence` 要掛著，訊息依旗標與掉的原因而不同。
 * - `model-provider.ts` 的 `resolveDefaultModel`：`agent-default-model` 指到的那一列要在而且啟用；指到哪一列是設定值。
 * - `assembly-root.ts` 組裝時對 `PERMISSION_PRESETS_SERVICE` 的檢查與 `assemblyDropErrorFor`：查的是服務有沒有折進來，不是列在不在清單上。
 *
 * @module
 */

export type RowReloadClass = 'startup-read' | 'mount-restart' | 'next-thread';

export interface RowRule {
  readonly id: string;
  readonly specifier: string;
  readonly pluginName: string;
  readonly reload: RowReloadClass;
  readonly reloadNote?: string;
  readonly protectedReason?: string;
  readonly startupFailure?: 'always' | 'live';
  readonly workspaceRequired?: string;
}

export const ROW_RULES: readonly RowRule[] = [
  { id: 'echo', specifier: '@nexus/plugin-echo', pluginName: 'echo', reload: 'next-thread' },
  {
    id: 'agent-instructions',
    specifier: '@nexus/plugin-agent-instructions',
    pluginName: 'agent-instructions',
    reload: 'next-thread',
  },
  {
    id: 'skill-invocation',
    specifier: '@nexus/plugin-skills/invocation',
    pluginName: 'skill-invocation',
    reload: 'next-thread',
  },
  {
    id: 'time-context',
    specifier: '@nexus/plugin-time-context',
    pluginName: 'time-context',
    reload: 'next-thread',
  },
  { id: 'skills', specifier: '@nexus/plugin-skills', pluginName: 'skills', reload: 'next-thread' },
  {
    id: 'plan-mode',
    specifier: '@nexus/plugin-plan-mode',
    pluginName: 'plan-mode',
    reload: 'next-thread',
  },
  { id: 'goal', specifier: '@nexus/plugin-goal', pluginName: 'goal', reload: 'next-thread' },
  { id: 'todo', specifier: '@nexus/plugin-todo', pluginName: 'todo', reload: 'next-thread' },
  {
    id: 'feedback',
    specifier: '@nexus/plugin-feedback',
    pluginName: 'feedback',
    reload: 'next-thread',
  },
  {
    id: 'present',
    specifier: '@nexus/plugin-present',
    pluginName: 'present',
    reload: 'next-thread',
  },
  {
    id: 'ask-user',
    specifier: '@nexus/plugin-ask-user',
    pluginName: 'ask-user',
    reload: 'next-thread',
  },
  {
    id: 'submit-record',
    specifier: '@nexus/plugin-submit-record',
    pluginName: 'submit-record',
    reload: 'next-thread',
  },
  {
    id: 'trajectory',
    specifier: '@nexus/plugin-trajectory',
    pluginName: 'trajectory',
    reload: 'next-thread',
  },
  {
    id: 'token-meter',
    specifier: '@nexus/plugin-token-meter',
    pluginName: 'token-meter',
    reload: 'next-thread',
  },
  {
    id: 'system-prompt',
    specifier: '@nexus/plugin-system-prompt',
    pluginName: 'system-prompt',
    reload: 'next-thread',
    startupFailure: 'always',
  },
  {
    id: 'repeat-reminder',
    specifier: '@nexus/core/repeat-reminder',
    pluginName: 'repeat-reminder',
    reload: 'next-thread',
  },
  {
    id: 'tool-result-pruner',
    specifier: '@nexus/core/tool-result-pruner',
    pluginName: 'tool-result-pruner',
    reload: 'next-thread',
  },
  {
    id: 'summarization',
    specifier: '@nexus/core/summarization',
    pluginName: 'summarization',
    reload: 'next-thread',
  },
  {
    id: 'observation-policy',
    specifier: '@nexus/core/observation-policy',
    pluginName: 'observation-policy',
    reload: 'next-thread',
  },
  {
    id: 'model-usage',
    specifier: '@nexus/core/model-usage',
    pluginName: 'model-usage',
    reload: 'next-thread',
  },
  {
    id: 'session-checkpoint-policy',
    specifier: '@nexus/core/session-checkpoint-policy',
    pluginName: 'session-checkpoint-policy',
    reload: 'next-thread',
  },
  {
    id: 'approval-gate',
    specifier: '@nexus/core/approval-gate',
    pluginName: 'approval-gate',
    reload: 'next-thread',
    protectedReason:
      '核准閘門不是一顆掛不掛隨人的 plugin：它由組裝時無條件建起來，今天沒有任何設定關得掉它。這一行如果安靜地被跳過，讀的人會以為核准已經關了——實際上照樣會問，而這台機器是多人共用的。',
  },
  {
    id: 'session-persistence',
    specifier: '@nexus/core/session-persistence',
    pluginName: 'session-persistence',
    reload: 'startup-read',
  },
  {
    id: 'thread-title',
    specifier: '#settings/thread-title',
    pluginName: 'thread-title',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講執行緒列表上標題的兩個上限。關掉它不會讓標題不再被裁切——裁切由讀清單那一側無條件做——只會讓這份設定讀起來像關掉了什麼。',
  },
  {
    id: 'thread-title-llm',
    specifier: '#settings/thread-title-llm',
    pluginName: 'thread-title-llm',
    reload: 'startup-read',
  },
  {
    id: 'thread-search',
    specifier: '#settings/thread-search',
    pluginName: 'thread-search',
    reload: 'startup-read',
  },
  {
    id: 'session-reference',
    specifier: '#settings/session-reference',
    pluginName: 'session-reference',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講用 `@` 引用別的會話時的四個上限（引用條數、候選筆數、每條來源的位元組、占模型窗口的比例）。關掉它不會讓引用停下來——`startupSetting` 把關掉的那一列當成沒有那一列，四個值於是回到 schema 的預設，其中比例是 dsh 的 0.2，對中文三條來源逼近摘要門檻，等於靜靜拿掉出廠調低的 0.1，只會讓這份設定讀起來像關掉了引用。要放寬，把數值調大。',
    startupFailure: 'always',
  },
  {
    id: 'thread-capacity',
    specifier: '#settings/thread-capacity',
    pluginName: 'thread-capacity',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講 serve 行程裡的 thread 數上限與閒置逐出的時間。關掉它不會讓上限或逐出消失——`startupSetting` 把關掉的那一列當成沒有那一列，兩個值於是回到 schema 的預設（500 條、閒置 2 小時撤出），到了上限照樣拒收新 thread、閒置的照樣被撤，只會讓這份設定讀起來像把保險絲拆了。要放寬，把數值調大；要關掉閒置逐出，把 `idleEvictAfterMs` 設成 0。',
  },
  {
    id: 'memory-gauge',
    specifier: '#settings/memory-gauge',
    pluginName: 'memory-gauge',
    reload: 'startup-read',
  },
  {
    id: 'ops-endpoints',
    specifier: '#settings/ops-endpoints',
    pluginName: 'ops-endpoints',
    reload: 'startup-read',
  },
  {
    id: 'embed-login',
    specifier: '#settings/embed-login',
    pluginName: 'embed-login',
    reload: 'startup-read',
  },
  {
    id: 'browser-session',
    specifier: '#settings/browser-session',
    pluginName: 'browser-session',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講瀏覽器 cookie 的絕對有效期。關掉它不會讓 cookie 不再過期——過期由 `BrowserAuth` 無條件做——只會讓這份設定讀起來像關掉了什麼。',
    startupFailure: 'always',
  },
  {
    id: 'deliverable-files',
    specifier: '#settings/deliverable-files',
    pluginName: 'deliverable-files',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講交付檔的三個上限（一頁的位元組、整檔的位元組、一頁的行數）。關掉它不會讓交付檔不再有上限——`startupSetting` 把關掉的那一列當成沒有那一列，三個值於是回到 schema 的預設，行為一個位元組都不變，只會讓這份設定讀起來像關掉了什麼。',
  },
  {
    id: 'tool-text',
    specifier: '#settings/tool-text',
    pluginName: 'tool-text',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講工具結果 meta 與壓縮摘要放上線的位元組上限。關掉它不會讓它們不再被截——`startupSetting` 把關掉的那一列當成沒有那一列，上限於是回到 schema 的預設，送出去的位元組一個都不變，只會讓這份設定讀起來像關掉了什麼。',
  },
  {
    id: 'projection-flush',
    specifier: '#settings/projection-flush',
    pluginName: 'projection-flush',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講插件投影 frame 的合併視窗毫秒數。關掉它不會讓合併停下來——`startupSetting` 把關掉的那一列當成沒有那一列，視窗於是回到 schema 的預設 100，合併照樣在，只會讓這份設定讀起來像把合併關了。',
  },
  {
    id: 'downlink',
    specifier: '#settings/downlink',
    pluginName: 'downlink',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講下行串流的心跳間隔與每條線的位元組上限。關掉它不會讓保護消失——`startupSetting` 把關掉的那一列當成沒有那一列，兩個值於是回到 schema 的預設（2000 毫秒、2 MiB），卡住的線照樣連兩拍沒排出去就被斷、積壓照樣超過上限就被收，只會讓這份設定讀起來像把保險絲拆了。要放寬，把數值調大。',
  },
  {
    id: 'tool-result-stash',
    specifier: '#settings/tool-result-stash',
    pluginName: 'tool-result-stash',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講過大工具結果暫存的根目錄與保留天數。關掉它不會讓工具結果不再暫存——`startupSetting` 把關掉的那一列當成沒有那一列，值於是回到 schema 的預設，暫存照樣寫在同一個位置，只會讓這份設定讀起來像關掉了什麼。',
  },
  {
    id: 'spill-policy',
    specifier: '#settings/spill-policy',
    pluginName: 'spill-policy',
    reload: 'startup-read',
  },
  {
    id: 'tool-fs-search',
    specifier: '#settings/tool-fs-search',
    pluginName: 'tool-fs-search',
    reload: 'next-thread',
  },
  {
    id: 'tool-fs',
    specifier: '#settings/tool-fs',
    pluginName: 'tool-fs',
    reload: 'next-thread',
    protectedReason:
      '這一列不裝任何東西，只講檔案工具的組態：`write`／`edit` 開關與讀檔的四個上限。關掉它確實會讓那個服務消失，但組裝點接著就落回「所有檔案工具全開、上限用內建常數」——原本寫了 `write: false` 的部署，關掉這一列反而把寫檔放回來，讀起來像把檔案工具關了，實際相反。要只讀，寫 `write: false`／`edit: false`。（dsh 關掉 `tool-fs` 是連讀寫檔工具都不註冊，方向相反；基座要求 `read_file` 一定在工具清單，表達不出來，偏離理由 1。）',
  },
  {
    id: 'background-subagents',
    specifier: '#settings/background-subagents',
    pluginName: 'background-subagents',
    reload: 'startup-read',
    startupFailure: 'always',
  },
  {
    id: 'subagent-model-selection',
    specifier: '#settings/subagent-model-selection',
    pluginName: 'subagent-model-selection',
    reload: 'startup-read',
  },
  {
    id: 'live-model',
    specifier: '#settings/live-model',
    pluginName: 'live-model',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講真實供應商的五個連線值（端點、模型 id、輸出上限、逾時、重試次數）。關掉它不會讓 `--live` 不再有這些值——`startupSetting` 把關掉的那一列當成沒有那一列，五個值於是回到 schema 的預設，連的還是同一個端點、同一顆模型，只會讓這份設定讀起來像關掉了什麼。',
    startupFailure: 'live',
  },
  {
    id: 'agent-default-model',
    specifier: '#settings/default-model',
    pluginName: 'default-model',
    reload: 'next-thread',
    reloadNote: '非 --live 時每條 thread 組裝才讀（assembly-root.ts 的 createCliModel）。',
    protectedReason:
      '這一列不裝任何東西，只講沒帶 `--live` 時用哪個模型提供者。關掉它不會讓模型沒有來源——`startupSetting` 把關掉的那一列當成沒有那一列，`provider` 於是回到預設的 `cli-script`（出貨清單上的腳本提供者），要用的提供者換不過去，只會讓這份設定讀起來像關掉了什麼。要換提供者是改它的 `provider`。',
  },
  {
    id: 'cli-script',
    specifier: '#settings/scripted-model',
    pluginName: 'scripted-model',
    reload: 'next-thread',
  },
  {
    id: 'recursion-limit',
    specifier: '#settings/recursion-limit',
    pluginName: 'recursion-limit',
    reload: 'next-thread',
    protectedReason:
      '這一列不裝任何東西，只講 agent 迴圈的 super-step 上限。關掉它確實會讓那個服務消失，但組裝點接著就落回內建的 100——**護欄還在**，關掉的只是「這台機器上它是多少」這句話。讀起來卻像把迴圈上限解除了，而基座自己那層是一萬。',
  },
  {
    id: 'turn-timeout',
    specifier: '#settings/turn-timeout',
    pluginName: 'turn-timeout',
    reload: 'startup-read',
    startupFailure: 'always',
  },
  {
    id: 'goal-round-cap',
    specifier: '#settings/goal-round-cap',
    pluginName: 'goal-round-cap',
    reload: 'startup-read',
    startupFailure: 'always',
  },
  {
    id: 'thread-deletion-store',
    specifier: '#settings/thread-deletion-store',
    pluginName: 'thread-deletion-store',
    reload: 'startup-read',
  },
  {
    id: 'agent-loop',
    specifier: '#settings/agent-loop',
    pluginName: 'agent-loop',
    reload: 'next-thread',
    protectedReason:
      '這一列不裝任何東西，只講每步同時在跑的工具呼叫上限。關掉它確實會讓那個服務消失，但組裝點接著就落回內建的 10——**上限還在**，關掉的只是「這台機器上它是多少」這句話。讀起來卻像把平行上限解除了，而基座自己那層是不限。',
  },
  {
    id: 'history-source',
    specifier: '#settings/history-source',
    pluginName: 'history-source',
    reload: 'next-thread',
  },
  {
    id: 'sandbox-policy',
    specifier: '@nexus/plugin-sandbox-policy',
    pluginName: 'sandbox-policy',
    reload: 'next-thread',
    reloadNote: '沒有 --workspace 時關掉是合法的，只剩那一句政策。',
    workspaceRequired:
      '有 --workspace（檔案系統有圍堵），但清單上的 sandbox-policy 那一列沒有掛（不存在或被停用）。它負責把檔案政策講給模型、記進日誌與提供升級；關掉它而 fence 照舊在擋，模型不知道自己被擋、也請不到升級。要嘛把那一列留著，要嘛不要給 --workspace。',
  },
  {
    id: 'permission-presets',
    specifier: '@nexus/plugin-permission-presets',
    pluginName: 'permission-presets',
    reload: 'next-thread',
    reloadNote: '它是 /permission 的唯一入口。沒有 --workspace 時關掉是合法的。',
    startupFailure: 'always',
    workspaceRequired:
      '有 --workspace（檔案系統有圍堵），但清單上的 permission-presets 那一列沒有掛（不存在或被停用）。它提供 /permission——切換檔案政策與核准政策的唯一入口；關掉它，會話中就沒有任何辦法改這兩顆旋鈕。要嘛把那一列留著，要嘛不要給 --workspace。',
  },
  {
    id: 'core-invariant',
    specifier: '@nexus/core/invariant',
    pluginName: 'core-invariant',
    reload: 'next-thread',
  },
  {
    id: 'commands-invariant',
    specifier: '@nexus/plugin-commands/invariant',
    pluginName: 'commands-invariant',
    reload: 'next-thread',
  },
  {
    id: 'goal-invariant',
    specifier: '@nexus/plugin-goal/invariant',
    pluginName: 'goal-invariant',
    reload: 'next-thread',
  },
  {
    id: 'plan-mode-invariant',
    specifier: '@nexus/plugin-plan-mode/invariant',
    pluginName: 'plan-mode-invariant',
    reload: 'next-thread',
  },
  {
    id: 'present-invariant',
    specifier: '@nexus/plugin-present/invariant',
    pluginName: 'present-invariant',
    reload: 'next-thread',
  },
  {
    id: 'workspace-changes-invariant',
    specifier: '@nexus/plugin-workspace-changes/invariant',
    pluginName: 'workspace-changes-invariant',
    reload: 'next-thread',
  },
  {
    id: 'sandbox-policy-invariant',
    specifier: '@nexus/plugin-sandbox-policy/invariant',
    pluginName: 'sandbox-policy-invariant',
    reload: 'next-thread',
  },
  {
    id: 'todo-invariant',
    specifier: '@nexus/plugin-todo/invariant',
    pluginName: 'todo-invariant',
    reload: 'next-thread',
  },
  {
    id: 'workspace-changes',
    specifier: '@nexus/plugin-workspace-changes',
    pluginName: 'workspace-changes',
    reload: 'next-thread',
  },
  {
    id: 'logger-console',
    specifier: '#settings/logger-console',
    pluginName: 'logger-console',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講伺服器日誌的等級門檻與格式。關掉它不會讓日誌停下來——`startupSetting` 把關掉的那一列當成沒有那一列，值於是回到 schema 的預設（info、文字格式），日誌照樣印，只會讓這份設定讀起來像把日誌關了。要少印，把 `levels.default` 調高。',
  },
  {
    id: 'attachment-images',
    specifier: '#settings/attachment-images',
    pluginName: 'attachment-images',
    reload: 'startup-read',
    protectedReason:
      '這一列不裝任何東西，只講同時規範化幾張圖。關掉它不會讓轉碼不再限流——`startupSetting` 把關掉的那一列當成沒有那一列，值於是回到 schema 的預設 2，超過的照樣排隊，只會讓這份設定讀起來像把限流拆了。要放寬，把數值調大（上限 8）。',
  },
  {
    id: 'host-tools',
    specifier: '#settings/host-tools',
    pluginName: 'host-tools',
    reload: 'startup-read',
  },
  {
    id: 'process-model',
    specifier: '#settings/process-model',
    pluginName: 'process-model',
    reload: 'startup-read',
  },
];
