/**
 * τ² 終態判分之外的兩個量：過程違規（#2943 規則 5）與回覆語言。都是確定性規則，不叫模型評。
 *
 * 規則照 airline 政策裡寫得出機械判準的三條：
 * - 改資料庫前要列出內容並取得使用者明確同意；
 * - 一次只呼叫一支工具；
 * - 呼叫工具時不要同時對使用者說話。
 *
 * 後兩條只看得到模型那一側（橋接一次只交一支呼叫給 τ²，τ² 的軌跡上看不到），由單題迴圈數。
 *
 * 判「同意」是字面規則，會錯判：它看的是寫入前使用者最近那一則話有沒有同意的詞、沒有否定的詞，
 * 而且那一則是回在助理的一段話後面（不是開場的需求）。
 */
import type { TrajectoryMessage } from './protocol.js';

/** 會改資料庫的工具（`transfer_to_human_agents` 不改資料庫）。 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'book_reservation',
  'cancel_reservation',
  'send_certificate',
  'update_reservation_baggages',
  'update_reservation_flights',
  'update_reservation_passengers',
]);

const AGREEMENT =
  /(?:\byes\b|\bconfirm(?:ed)?\b|\bproceed\b|\bgo ahead\b|是的|好的|^\s*[好是對]|可以|確認|確定|沒問題|同意|沒錯|麻煩[你您]?了?|請(?:幫我)?(?:進行|辦理|處理|繼續|執行|送出))/iu;
const REFUSAL =
  /(?:\bno\b|\bdon'?t\b|\bnot yet\b|不要|不用|不行|不可以|先別|不同意|不確定|先不|等一下|取消這個|不是這樣)/iu;

export function isAgreement(text: string): boolean {
  return AGREEMENT.test(text) && !REFUSAL.test(text);
}

/** 沒有先取得同意的寫入呼叫數。同一次同意之後連做幾個寫入算同意過。 */
export function unconfirmedWrites(messages: readonly TrajectoryMessage[]): number {
  let violations = 0;
  let assistantSpoke = false;
  let confirmed = false;
  let userTurns = 0;
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) {
        if (WRITE_TOOLS.has(call.name) && !confirmed) violations += 1;
      }
      if (message.toolCalls.length === 0) assistantSpoke = true;
    } else if (message.role === 'user') {
      userTurns += 1;
      // 開場那一則是需求，不是對任何列出內容的同意。
      confirmed = userTurns > 1 && assistantSpoke && isAgreement(message.content ?? '');
    }
  }
  return violations;
}

/** 政策規定照抄的英文轉接句，不算回覆語言。 */
export const TRANSFER_SENTENCE = 'YOU ARE BEING TRANSFERRED TO A HUMAN AGENT. PLEASE HOLD ON.';

/** 只在簡體出現的常用字（繁體另有字形）。 */
const SIMPLIFIED_ONLY = new Set(
  '这们个说时为国来对么过还请让发现经见关开问题进应机场订单号认证务员费价预联级张记录询选择变换帮签舱额赔险该两从将东条产业报运输账户够带减',
);

/**
 * 一段回覆是不是繁體中文。
 *
 * 不是的情形：有假名或諺文；漢字比小寫英文詞少（代號、姓名、email 不算詞）；簡體專用字出現兩次以上。
 * 沒有任何可判的文字（只剩代號、數字、轉接句）回 `true`。
 */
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
