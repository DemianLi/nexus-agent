/**
 * 一則 root 回覆定稿的指紋（[#3572](https://github.com/DemianLi/nexus-agent/issues/3572)）：`message-finish` 帶著它，收的人拿自己拼出來的字
 * 比，抓傳輸或補送造成的漏字、重字。
 *
 * **送指紋不送全文**：全文等於整則回覆傳兩次。**自己算 FNV-1a、不用 `crypto.subtle`**：它只在 secure context 有（內網走 http 的部署
 * 拿不到），又是非同步的，折疊器是同步的純函式。這裡只防意外、不防竄改。
 */
export interface ReplyDigest {
  /** 正文的指紋：`<長度>:<FNV-1a 32 位元>`，兩者都以 UTF-16 code unit 算。 */
  readonly text: string;
  /** 推理的指紋，同 {@link text}；沒有推理就是空字串的指紋。 */
  readonly reasoning: string;
}

function fingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  return `${value.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function replyDigest(text: string, reasoning: string): ReplyDigest {
  return { text: fingerprint(text), reasoning: fingerprint(reasoning) };
}

/** 線上讀到的 `digest` 欄位；形狀不對當沒有（舊 server、歷史的 frame 都沒帶）。 */
export function asReplyDigest(value: unknown): ReplyDigest | undefined {
  const digest = value as Partial<ReplyDigest> | null | undefined;
  return typeof digest?.text === 'string' && typeof digest.reasoning === 'string'
    ? { text: digest.text, reasoning: digest.reasoning }
    : undefined;
}
