/**
 * MCP 那一列的核准宣告：哪些工具要先讓人看過。
 *
 * 回 `ask` 之後的事（政策 never、沒有管道、背景子代理、人按不允許）全在 core 的
 * `nexusApprovalGate` 中介層，碼也沿用那裡的 `APPROVAL_*`。
 *
 * 宣告寫在 MCP 那一列：內部系統的寫入全走 MCP，「哪台、哪幾支要人看過」是部署方的業務判斷，要能寫在設定裡。
 *
 * ## 形狀
 *
 * - `default`：`ask`（預設）這台的工具都要人核准；`allow` 都不問。
 * - `exempt`：`default: ask` 時免問的工具，寫 **server 自己公告的名字（raw name）**，只收精確名字。
 *
 * **沒寫 `approval` 等同 `default: ask`，整台都問**：部署方忘了寫宣告時，結果應該是多問一次，不是寫入沒經過人。
 * 唯讀的 server 明寫 `approval: { default: allow }`。
 *
 * **失敗的方向都是多問**：`exempt` 打錯字，那一支照樣被問；server 下一次組裝多出新工具，新工具照 `default` 被問。反過來的形狀
 * （列「要問」的工具）在這兩種情況都會靜靜放行寫入，所以不採用。比對用 raw name：模型看到的 public name 可能被
 * 換字、補指紋（`names.ts`），寫設定的人對不上。
 *
 * **不讀 MCP 的 tool annotations**：SDK 說明寫明那些只是 hint，client 不該依不受信任的 server 給的 annotations 做決定。
 *
 * @module
 */

import { declareSubmitChecks } from '@nexus/sdk/v2';
import type { ToolGateRuleSet } from '@nexus/tools';
import { z } from 'zod';

import { publicToolName } from './names.js';

/** 這一列的核准宣告。 */
export const mcpApprovalSchema = z
  .strictObject({
    /** `ask`：這台的工具都要人核准；`allow`：都不問。省略即 `ask`。 */
    default: z.enum(['ask', 'allow']).default('ask'),
    /** `default: ask` 時免問的工具：server 自己公告的名字，精確比對。 */
    exempt: z.array(z.string().min(1)).optional(),
  })
  .superRefine((approval, ctx) => {
    // 寫了就算，空陣列也算：這組寫法沒有意義，而且看起來像「只問這幾支」，會讓人以為有在擋。
    if (approval.default === 'allow' && approval.exempt !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['exempt'],
        message:
          'default 是 allow 時不能寫 exempt：allow 已經整台都不問。要「只問這幾支」做不到，請改成 default: ask，再把不用問的列進 exempt',
      });
    }
  })
  .meta(declareSubmitChecks('`default` 是 `allow` 時不能寫 `exempt`'));

/** 驗過的核准宣告。 */
export type McpApproval = z.infer<typeof mcpApprovalSchema>;

/**
 * 建這一列的閘門規則。
 *
 * @param serverName - 這一台 server 的命名空間，進 `reason`。
 * @param approval - 驗過的宣告。
 * @param rawNameOf - 這一列註冊的工具：public name → raw name。不在表上的工具不是這一列的，沒有規則比得到。
 * @returns 要登記的規則，一支非豁免工具一條；`default: allow`、或 `tools/list` 一支都沒列出時是 `undefined`（不登記：沒有工具可擋）。
 */
export function mcpApprovalRules(
  serverName: string,
  approval: McpApproval,
  rawNameOf: ReadonlyMap<string, string>,
): ToolGateRuleSet | undefined {
  if (approval.default === 'allow' || rawNameOf.size === 0) return undefined;
  const exempt = new Set(approval.exempt ?? []);
  return {
    rules: [...rawNameOf]
      .filter(([, rawName]) => !exempt.has(rawName))
      .map(([name, rawName]) => ({
        match: { kind: 'names', names: [name] },
        decision: 'ask',
        reason: [approvalReason(serverName, rawName)],
      })),
  };
}

/** {@link mcpLateApprovalRules} 看的一台。 */
export interface McpApprovalClaim {
  readonly serverName: string;
  readonly approval: McpApproval;
  /** 現在登記給這一台的工具：public name → raw name；還沒連上是 `undefined`。 */
  readonly rawNameOf: ReadonlyMap<string, string> | undefined;
  /** 掛載時就登記了自己的 {@link mcpApprovalRules}：這裡放行，由那一位決定。 */
  readonly gated: boolean;
}

/**
 * 這條對話有還沒連上的台時多登記的那一位，每次判斷時照當下重算。
 *
 * **看名字現在登記給哪一台，不看前綴**：`a` 與 `a__b` 兩台的前綴重疊，`mcp__a__b__x` 是誰的只有登記知道。登記了的照那一台自己的設定問，
 * 理由也寫那一台。沒登記的才比前綴，照還沒連上的那台問：`exempt` 的放行，其餘都問；落在兩台的前綴裡時，兩台都免問才放行。
 * 公開名被截短或換字時前綴仍完整（`names.ts`：前綴最長 39 字，截斷留 51 字）。
 *
 * @param claims - 每一台；再試也不會好的不列，它不會有工具。
 */
export function mcpLateApprovalRules(claims: readonly McpApprovalClaim[]): ToolGateRuleSet {
  const pass = (names: readonly string[]): ToolGateRuleSet['rules'] =>
    names.length === 0 ? [] : [{ match: { kind: 'names', names }, decision: 'pass' }];
  const registered = claims.flatMap(({ serverName, approval, rawNameOf, gated }) =>
    rawNameOf === undefined
      ? []
      : [
          ...(gated ? [] : (mcpApprovalRules(serverName, approval, rawNameOf)?.rules ?? [])),
          ...pass([...rawNameOf.keys()]),
        ],
  );
  const asking = claims
    .filter(({ approval, rawNameOf }) => rawNameOf === undefined && approval.default === 'ask')
    .map(({ serverName, approval }) => ({
      serverName,
      prefix: `mcp__${serverName}__`,
      exempt: (approval.exempt ?? []).map((raw) => publicToolName(serverName, raw)),
    }))
    // 理由寫前綴最長的那一台。
    .sort((one, other) => other.prefix.length - one.prefix.length);
  const exempt = asking
    .flatMap((each) => each.exempt)
    .filter((name) =>
      asking.every((each) => !name.startsWith(each.prefix) || each.exempt.includes(name)),
    );
  return {
    rules: [
      ...registered,
      ...pass(exempt),
      ...asking.map(({ serverName, prefix }): ToolGateRuleSet['rules'][number] => {
        const [before, after] = reasonAround(serverName);
        return {
          match: { kind: 'prefix', prefix },
          decision: 'ask',
          reason: [before, { slot: 'after-prefix' }, after],
        };
      }),
    ],
  };
}

/** 理由裡工具名前後的字。 */
function reasonAround(serverName: string): readonly [before: string, after: string] {
  return [`MCP server ${serverName} 的工具 `, ' 要先讓人看過（設定 approval）'];
}

/**
 * 給人看的理由：寫 server 名與 raw name。被補了指紋的 public name 人看不懂。
 *
 * @param serverName - server 的命名空間。
 * @param rawName - server 自己公告的工具名。
 * @returns 進 `approval/asked` 與回絕文字的那一句。
 */
export function approvalReason(serverName: string, rawName: string): string {
  return reasonAround(serverName).join(rawName);
}

/**
 * `exempt` 裡 `tools/list` 沒列出的名字。只拿來警告：server 換版本後工具清單本來就會變，而這個錯的方向是多問。
 *
 * @param approval - 驗過的宣告。
 * @param rawNames - 這一次 `tools/list` 列出的 raw name。
 * @returns 沒對到的名字，照宣告順序。
 */
export function unknownExempt(approval: McpApproval, rawNames: Iterable<string>): string[] {
  return unlisted(approval.exempt, rawNames);
}

/**
 * @param declared - 設定裡寫的 raw name。
 * @param rawNames - 這一次 `tools/list` 列出的 raw name。
 * @returns 沒對到的名字，照宣告順序。
 */
export function unlisted(
  declared: readonly string[] | undefined,
  rawNames: Iterable<string>,
): string[] {
  const listed = new Set(rawNames);
  return (declared ?? []).filter((name) => !listed.has(name));
}
