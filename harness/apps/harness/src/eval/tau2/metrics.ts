import type { DriverTool, TrajectoryMessage } from './protocol.js';

export function writeToolNames(tools: readonly DriverTool[]): ReadonlySet<string> {
  const names = new Set(tools.filter((tool) => tool.type === 'write').map((tool) => tool.name));
  if (names.size === 0)
    throw new Error('τ² 沒有把任何領域工具標成 write，「沒先取得同意就寫入」量不到');
  return names;
}

export function agentSideViolations(
  message: { readonly text: string; readonly toolNames: readonly string[] },
  domainPrefix: string,
): { readonly textWithToolCall: boolean; readonly parallelToolCalls: boolean } {
  const domain = message.toolNames.filter((name) => name.startsWith(domainPrefix));
  return {
    textWithToolCall: domain.length > 0 && message.text.trim() !== '',
    parallelToolCalls: domain.length > 1,
  };
}

const AGREEMENT =
  /(?:\byes\b|\bconfirm(?:ed)?\b|\bproceed\b|\bgo ahead\b|是的|好的|^\s*[好是對]|可以|確認|確定|沒問題|同意|沒錯)/iu;
const REFUSAL =
  /(?:\bno\b|\bdon'?t\b|\bnot yet\b|不要|不用|不行|不可以|先別|不同意|不確定|先不|等一下|取消這個|不是這樣)/iu;

const QUESTION_END = /嗎[\s？?]*$/u;

export function isAgreement(text: string): boolean {
  return AGREEMENT.test(text) && !REFUSAL.test(text) && !QUESTION_END.test(text);
}

export function unconfirmedWrites(
  messages: readonly TrajectoryMessage[],
  writeTools: ReadonlySet<string>,
): number {
  let violations = 0;
  let assistantSpoke = false;
  let confirmed = false;
  let userTurns = 0;
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) {
        if (writeTools.has(call.name) && !confirmed) violations += 1;
      }
      if (message.toolCalls.length === 0) assistantSpoke = true;
    } else if (message.role === 'user' && message.toolCalls.length === 0) {
      // 帶工具呼叫的 user 訊息是模擬使用者自己動手，不是對助理的回話。
      userTurns += 1;
      confirmed = userTurns > 1 && assistantSpoke && isAgreement(message.content ?? '');
      assistantSpoke = false;
    }
  }
  return violations;
}

/** 政策規定照抄的英文轉接句，不算回覆語言。 */
export const TRANSFER_SENTENCE = 'YOU ARE BEING TRANSFERRED TO A HUMAN AGENT. PLEASE HOLD ON.';

const SIMPLIFIED_ONLY = new Set(
  '这们个说时为国来对么过还请让发现经见关开问题进应机场订单号认证务员费价预联级张记录询选择变换帮签舱额赔险该两从将东条产业报运输账户够带减',
);

export function isZhTw(text: string): boolean {
  const body = text
    .replaceAll(TRANSFER_SENTENCE, ' ')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/\S+@\S+/gu, ' ')
    .replace(/\b[A-Za-z]*[_\d][\w-]*/gu, ' ');
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(body)) return false;
  const han = body.match(/\p{Script=Han}/gu) ?? [];
  const words = body.match(/\b[a-z]{2,}\b/gu) ?? [];
  if (han.length < words.length) return false;
  return han.filter((char) => SIMPLIFIED_ONLY.has(char)).length < 2;
}
