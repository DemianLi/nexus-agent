/**
 * **輪事件的字面值只許白名單**。
 *
 * 「輪何時開、何時收、為什麼收」由 `@nexus/core` 的 `turn-fold.ts` 回答。`harness/` 底下的非測試檔（`*.test.ts`、`*.fixture.ts` 以外）
 * 只要出現 `'turn/start'`、`'turn/end'`、`'turn/failed'`、`'session/end-seed'` 這四個字串字面值，就要列在下面，並寫明身分。
 * 新增一個沒列的檔就紅；列了的檔多出沒列的字面值也紅；名單上的檔不再出現字面值了也紅（回來把它從名單拿掉）。
 *
 * 身分：
 *
 * - `WRITER` 寫方：往日誌寫輪事件（含評測與夾具產生器寫出的日誌）。
 * - `FOLD` fold 本身：`turn-fold.ts`。
 * - `FOLD_READER` 讀方（輪界問 fold）：輪的開、收、帶過來問 `foldTurn`；字面值只用來分派自己的記帳或內容。
 * - `CONTENT` 只讀內容（輪界另外問 fold 的檔，只要字面值本身只讀內容，也算這一格）：只讀 `turn/start` 的內容、`turn/end` 的 `reason`，或把 `session/end-seed` 當生命週期點，不推導輪界。
 * - `DECLARATION` 宣告與驗證：事件種類的宣告、清單與讀盤驗證。
 * - `FAILURE` 失敗訊號：把 `turn/failed` 當失敗讀。
 * - `RAW_REPAIR` 原始紀錄修復：作用在還沒驗過的原始紀錄上（目前沒有檔落在這一格；`jsonl-session-store.ts` 引的是 `turn-fold.ts` 的常數，沒有字面值）。
 *
 * 用 TypeScript 的語法樹掃字串字面值，註解與型別名裡的字不算。掃 `harness/` 底下的 `.ts`、`.tsx`、`.js`、`.mjs` 等，跳過 `node_modules`、`dist`、`lib`、`vendor`、`native`。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const HARNESS_ROOT = join(fileURLToPath(new URL('../../../../', import.meta.url)), 'harness');

const LITERALS: ReadonlySet<string> = new Set([
  'turn/start',
  'turn/end',
  'turn/failed',
  'session/end-seed',
]);

type Identity =
  'WRITER' | 'FOLD' | 'FOLD_READER' | 'CONTENT' | 'DECLARATION' | 'FAILURE' | 'RAW_REPAIR';

interface Entry {
  readonly identity: Identity;
  readonly literals: readonly string[];
  readonly why: string;
}

const ALLOWED: Readonly<Record<string, Entry>> = {
  'apps/harness/src/attachment-reference.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '掃 `turn/start` 帶的附件參照',
  },
  'apps/harness/src/background-subagents.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end', 'turn/failed'],
    why: '背景子代理的輪由它寫（`log.append`）；另一處只讀 `turn/start` 判斷「送出後有沒有新事件」',
  },
  'apps/harness/src/cli.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end', 'turn/failed'],
    why: '`runTurn` 寫 CLI 的輪',
  },
  'apps/harness/src/conversation-history.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'],
    why: '輪界問 `foldTurn`；字面值只用來分派歷史的框、分頁與自己的記帳',
  },
  'apps/harness/src/eval/assembly.ts': {
    identity: 'WRITER',
    literals: ['turn/start'],
    why: '評測組裝往行程內的日誌寫每輪人說的話',
  },
  'apps/harness/src/eval/injection-deferral/runner.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '評測 runner 往自己的日誌寫輪',
  },
  'apps/harness/src/eval/session-draft.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/end', 'turn/failed'],
    why: '輪界問 `foldTurn`；字面值只用來分派自己的草稿記帳',
  },
  'apps/harness/src/eval/session-scan.ts': {
    identity: 'CONTENT',
    literals: ['turn/start', 'turn/end', 'session/end-seed'],
    why: '算重複鏈：讀 `turn/start` 的來源、`turn/end` 的原因，`session/end-seed` 只是鏈的重設點，不算輪',
  },
  'apps/harness/src/eval/summary-fidelity/runner.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '評測 runner 往自己的日誌寫輪',
  },
  'apps/harness/src/goal-driver.ts': {
    identity: 'CONTENT',
    literals: ['turn/start', 'turn/end'],
    why: '字面值只讀 `turn/end` 的 `reason` 與 goal 輪的 `goalId`；輪界問 `foldTurn` 但那不靠這些字面值',
  },
  'apps/harness/src/image-offload-wire.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的內容',
  },
  'apps/harness/src/session-list.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '會話清單讀 `turn/start` 的內容與時間',
  },
  'apps/harness/src/session-log-closers-table.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌本文；補什麼由 `closersOf` 算，自己不推輪界',
  },
  'apps/harness/src/session-log-validation.ts': {
    identity: 'DECLARATION',
    literals: ['turn/start', 'session/end-seed'],
    why: '讀盤驗證：`inherited` 的 `session/end-seed` 與第一顆 `turn/start` 的 `kind`',
  },
  'apps/harness/src/session-reference.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的內容',
  },
  'apps/harness/src/session-title-llm.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的內容',
  },
  'apps/harness/src/session-title.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的內容',
  },
  'apps/harness/src/smoke/violations.ts': {
    identity: 'FAILURE',
    literals: ['turn/failed'],
    why: '把 `turn/failed` 當失敗訊號',
  },
  'apps/harness/src/snapshot/record.ts': {
    identity: 'FAILURE',
    literals: ['turn/failed'],
    why: '把 `turn/failed` 當失敗訊號',
  },
  'apps/harness/src/thread-pump.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end', 'turn/failed'],
    why: '`ThreadPump` 寫輪的開與收（寫方歸 #2573）',
  },
  'apps/harness/src/thread-search.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的文字做搜尋',
  },
  'apps/harness/src/turn-labels/turn-label-writer.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: "人工更正前確認 `turnSeq` 指的是一顆 `turn/start {kind:'message'}`",
  },
  'apps/harness/src/turn-stats/derive-turns.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start', 'turn/end', 'turn/failed'],
    why: '輪界問 `foldTurn`；字面值只用來分派每題的結果：提問的內容、`turn/end` 的原因、失敗',
  },
  'packages/nexus-core/src/conversation-replay.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start', 'turn/end', 'session/end-seed'],
    why: '輪界問 `foldTurn`；字面值只用來分派模型看到的訊息與 `reason`',
  },
  'packages/nexus-core/src/history-recall.ts': {
    identity: 'CONTENT',
    literals: ['session/end-seed'],
    why: '`session/end-seed` 只當摘要切點的重設點',
  },
  'packages/nexus-core/src/inbox.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 帶的 `requestId`、`runId`',
  },
  'packages/nexus-core/src/interrupted-turn.ts': {
    identity: 'WRITER',
    literals: ['turn/end'],
    why: '補結寫 `turn/end {interrupted}`；掃描的輪界問 `foldTurn`',
  },
  'packages/nexus-core/src/known-event-types.ts': {
    identity: 'DECLARATION',
    literals: ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'],
    why: '已知事件種類的清單',
  },
  'packages/nexus-core/src/langchain-message-adapter.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '只在型別上引 `turn/start` 的內容',
  },
  'packages/nexus-core/src/message-source.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '只在型別上引 `turn/start` 的內容',
  },
  'packages/nexus-core/src/model-history.ts': {
    identity: 'CONTENT',
    literals: ['session/end-seed'],
    why: '`session/end-seed` 在「看到就整份重建已推出的歷史」的事件清單裡，不判輪界',
  },
  'packages/nexus-core/src/session-log.ts': {
    identity: 'DECLARATION',
    literals: ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'],
    why: '事件宣告、驗證，與 `SessionLog` 寫 `session/end-seed`、分叉切點',
  },
  'packages/nexus-core/src/session-telemetry-coordinator.ts': {
    identity: 'FAILURE',
    literals: ['turn/failed'],
    why: '把 `turn/failed` 當失敗訊號定嚴重度',
  },
  'packages/nexus-core/src/turn-fold.ts': {
    identity: 'FOLD',
    literals: ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'],
    why: '輪界的 fold 本身',
  },
  'packages/nexus-goal/src/fold.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的 goal 輪次',
  },
  'packages/nexus-plugin-goal/src/authority.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '只在型別上引 `turn/start` 的內容',
  },
  'packages/nexus-plugin-goal/src/service.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 goal 輪的 `turn/start` 內容',
  },
  'packages/nexus-plugin-mcp/src/sentence.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的 `kind`，數使用者說到第幾句',
  },
  'packages/nexus-plugin-permission-presets/src/index.ts': {
    identity: 'CONTENT',
    literals: ['session/end-seed'],
    why: '`session/end-seed` 只當往回找的邊',
  },
  'packages/nexus-plugin-plan-mode/src/index.ts': {
    identity: 'CONTENT',
    literals: ['session/end-seed'],
    why: '`session/end-seed` 只當「這份日誌是續接回來的」的生命週期點（續接提示），不判輪界',
  },
  'packages/nexus-plugin-time-context/src/index.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 `turn/start` 的 `clientTimeZone`',
  },
  'packages/nexus-plugin-token-meter/src/fold.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'],
    why: '輪界問 `foldTurn`；字面值只用來分派自己的記帳；`session/end-seed` 收掉開著的呼叫是記帳，跟 `session-stats.ts` 用 `startsSegment` 做的是同一件事，只是這裡的 `switch` 本來就以事件種類分派，沒有改寫（#3380 NOTE 4 留下，不是判輪界）',
  },
  'packages/nexus-plugin-trajectory/src/trajectory.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start', 'turn/end', 'turn/failed'],
    why: '輪界問 `foldTurn`；字面值只用來分派軌跡自己的記帳',
  },
  'packages/nexus-plugin-workspace-changes/src/index.ts': {
    identity: 'FOLD_READER',
    literals: ['turn/start'],
    why: '輪界問 `foldTurn`；字面值只用來認開輪的那顆是不是背景子代理的結算通知',
  },
  'scripts/session-format-fixtures/generate.ts': {
    identity: 'CONTENT',
    literals: ['turn/end'],
    why: '把補結序列化成 `expected.json`，只讀 `turn/end` 的 `reason`；日誌是 CLI 與 `trigger-*.ts` 寫的',
  },
  'scripts/session-format-fixtures/in-tree/trigger-carried-turn.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-client-time-zone.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-embed-profile.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-mention.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-open-turn.ts': {
    identity: 'WRITER',
    literals: ['turn/start'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-retry-attempt.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-subagent-header.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-summary-missing.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-turn-feedback-tail.ts': {
    identity: 'WRITER',
    literals: ['turn/start', 'turn/end'],
    why: '夾具產生器寫出日誌',
  },
  'scripts/session-format-fixtures/in-tree/trigger-turn-feedback.ts': {
    identity: 'CONTENT',
    literals: ['turn/start'],
    why: '讀 CLI 寫好的第一顆 `turn/start` 的 `seq` 當評分目標，不寫輪事件',
  },
};

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'lib', 'vendor', 'native', '.cordis']);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|fixture)\.(?:ts|tsx|js|mjs)$/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...sourceFiles(full));
    } else if (
      SOURCE.test(entry.name) &&
      !TEST_FILE.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

/** 檔裡出現的那四種字面值，各一次，排序。 */
function literalsIn(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      LITERALS.has(node.text)
    ) {
      found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found].sort();
}

function scan(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const file of sourceFiles(HARNESS_ROOT)) {
    const found = literalsIn(file, readFileSync(file, 'utf8'));
    if (found.length > 0) out[relative(HARNESS_ROOT, file).split('\\').join('/')] = found;
  }
  return out;
}

describe('輪事件字面值白名單', () => {
  const found = scan();

  it('出現字面值的檔都列在名單上', () => {
    const unlisted = Object.keys(found).filter((file) => ALLOWED[file] === undefined);
    expect(unlisted, '新增的檔要列進 ALLOWED 並寫明身分；輪的開收問 turn-fold').toEqual([]);
  });

  it('名單上的檔都還有字面值', () => {
    const gone = Object.keys(ALLOWED).filter((file) => found[file] === undefined);
    expect(gone, '已經沒有字面值的檔要從 ALLOWED 拿掉').toEqual([]);
  });

  it('每個檔的字面值跟名單寫的一樣', () => {
    const drift = Object.entries(found)
      .filter(([file]) => ALLOWED[file] !== undefined)
      .filter(([file, literals]) => [...ALLOWED[file]!.literals].sort().join() !== literals.join())
      .map(([file, literals]) => `${file}: ${literals.join(',')}`);
    expect(drift).toEqual([]);
  });

  it('只有 turn-fold.ts 的身分是 FOLD', () => {
    const folds = Object.entries(ALLOWED)
      .filter(([, entry]) => entry.identity === 'FOLD')
      .map(([file]) => file);
    expect(folds).toEqual(['packages/nexus-core/src/turn-fold.ts']);
  });

  it('每一列都寫了為什麼', () => {
    const blank = Object.entries(ALLOWED)
      .filter(([, entry]) => entry.why.trim() === '')
      .map(([file]) => file);
    expect(blank).toEqual([]);
  });

  it('抓得到字串字面值，不抓註解', () => {
    expect(literalsIn('a.ts', "const a = 'turn/end'; // 'turn/start'")).toEqual(['turn/end']);
    expect(literalsIn('a.ts', 'const a = `session/end-seed`;')).toEqual(['session/end-seed']);
    expect(literalsIn('a.ts', "/** 'turn/failed' */ const b = 1;")).toEqual([]);
  });
});
