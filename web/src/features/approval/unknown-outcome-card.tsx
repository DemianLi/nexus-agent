/**
 * 「上一次的結果不明」的面板（[#4801](https://github.com/DemianLi/nexus-agent/issues/4801)）：先寫舊的那幾筆，再寫眼前要做的，
 * 每一筆不明各選一個。規則在 `docs/development/web-ui.md` §4.3。
 *
 * - 一筆時按鈕固定在可捲區的下面；好幾筆時每筆的按鈕跟著那一筆。
 * - 選完最後一筆就送出；任何一筆選「停在這裡」立刻送出，還沒選的填「停在這裡」（只在送出的那份裡，不記成人選過）。
 * - **伺服器收下才收卡**。送出中按鈕鎖住但留得住焦點；失敗解鎖，選過的還在。
 */

import type { PendingUnknownOutcome, UnknownOutcomeItem } from '@nexus/wire';
import { Check } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Params } from '@/features/approval/params';
import { Surface } from '@/shared/blocks/surface';

export type UnknownOutcomeChoice = 'done' | 'redo' | 'stop';

export interface UnknownOutcomeAnswer {
  readonly log: string;
  readonly seq: number;
  readonly choice: UnknownOutcomeChoice;
}

const LABELS: Record<UnknownOutcomeChoice, string> = {
  done: '已經完成，繼續',
  redo: '再做一次',
  stop: '停在這裡',
};

export const ANSWERED_ELSEWHERE_TEXT = '已經有人答了';
export const RESEND_HINT = '改任何一筆，就會把全部再送一次。';
export const NOT_ACCEPTED_TEXT = '這次的選擇沒有被收下。';
export const MAYBE_ANSWERED_TEXT =
  '可能已經有人答了，或這條對話已經刪除。重新整理可以看到目前的狀態。';

/** 「已經有人答了」；讀得懂對方的選擇就一起寫出來。 */
export function answeredElsewhereText(
  recorded: readonly UnknownOutcomeAnswer[] | undefined,
): string {
  if (recorded === undefined) return ANSWERED_ELSEWHERE_TEXT;
  const chosen = recorded.map((each, index) =>
    recorded.length > 1
      ? `第 ${index + 1} 筆「${LABELS[each.choice]}」`
      : `「${LABELS[each.choice]}」`,
  );
  return `${ANSWERED_ELSEWHERE_TEXT}，對方選的是${chosen.join('、')}`;
}
export const UNREADABLE_TEXT = '這個子代理的紀錄讀不到，不知道它做過什麼';
export const TRUNCATED_TEXT = '參數太長，這裡只有截短的一段。';

const TIME_FORMAT = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short', timeStyle: 'short' });

function reasonText(code: string | undefined): string {
  if (code === undefined) return '沒有收到結果';
  if (code === 'MCP_INTERRUPTED') return '送出之後斷線了';
  if (code === 'MCP_TIMEOUT') return '送出之後逾時了';
  return `中斷了（${code}）`;
}

/** 伺服器講「有人答了」的兩種自己成句，不接在「沒送出去」後面。 */
function failureText(error: string): string {
  if (error === ANSWERED_ELSEWHERE_TEXT) return NOT_ACCEPTED_TEXT;
  if (error === MAYBE_ANSWERED_TEXT) return error;
  return `沒送出去：${error}`;
}

function keyOf(item: { readonly log: string; readonly seq: number }): string {
  return JSON.stringify([item.log, item.seq]);
}

/** 按下去會怎樣，照舊的那一筆跟眼前這筆是不是同一個工具分。 */
function consequences(item: UnknownOutcomeItem, currentTool: string): string[] {
  const same = item.unreadable !== true && item.tool === currentTool;
  return [
    same ? '已經完成：眼前這次不會執行。' : '已經完成：眼前這次照一般規則走，需要時會再請你核准。',
    ...(item.unreadable === true
      ? []
      : [
          same
            ? '再做一次：執行眼前這次，用眼前的參數。'
            : '再做一次：先重做舊的，眼前這次先不執行。',
        ]),
    '停在這裡：不執行，這一輪結束，下次還會再問。',
  ];
}

function Call({ tool, args, truncated }: { tool: string; args: string; truncated?: boolean }) {
  return (
    <>
      <code className="w-fit font-mono font-medium text-tip wrap-anywhere">{tool}</code>
      <Params args={args} className="wrap-anywhere" />
      {truncated === true && <p className="text-body">{TRUNCATED_TEXT}</p>}
    </>
  );
}

function Old({ item }: { item: UnknownOutcomeItem }) {
  const agent = item.agent === undefined ? undefined : `子代理「${item.agent}」做的`;
  if (item.unreadable === true) {
    return (
      <>
        {agent !== undefined && <p className="text-muted-foreground text-tip">{agent}</p>}
        <p className="text-body">{UNREADABLE_TEXT}</p>
      </>
    );
  }
  return (
    <>
      <p className="text-muted-foreground text-tip wrap-anywhere">
        {[TIME_FORMAT.format(item.time), reasonText(item.code), agent]
          .filter((part) => part !== undefined)
          .join('・')}
      </p>
      <Call
        tool={item.tool}
        args={item.arguments}
        {...(item.argumentsTruncated === undefined ? {} : { truncated: item.argumentsTruncated })}
      />
    </>
  );
}

export function UnknownOutcomeCard({
  pending,
  busy,
  onAnswer,
}: {
  pending: PendingUnknownOutcome;
  busy: boolean;
  /**
   * 送出整張的回答。回失敗的原因；`undefined` 是收下了。`onElsewhere` 在伺服器說別人先答了的時候叫，帶它記下的選擇
   * （讀不懂就是 `undefined`）。
   */
  onAnswer: (
    answers: readonly UnknownOutcomeAnswer[],
    onElsewhere: (recorded: readonly UnknownOutcomeAnswer[] | undefined) => void,
  ) => Promise<string | undefined>;
}) {
  const [picks, setPicks] = useState<ReadonlyMap<string, UnknownOutcomeChoice>>(new Map());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [elsewhere, setElsewhere] = useState<string | undefined>(undefined);
  // 連點兩下時第二下比重畫早到，state 擋不住。
  const inFlight = useRef(false);
  const many = pending.items.length > 1;
  const locked = busy || sending;

  async function choose(item: UnknownOutcomeItem, choice: UnknownOutcomeChoice) {
    if (inFlight.current || busy) return;
    const next = new Map(picks).set(keyOf(item), choice);
    setPicks(next);
    if (choice !== 'stop' && pending.items.some((each) => !next.has(keyOf(each)))) return;
    inFlight.current = true;
    setSending(true);
    setError(undefined);
    setElsewhere(undefined);
    const failed = await onAnswer(
      pending.items.map((each) => ({
        log: each.log,
        seq: each.seq,
        choice: next.get(keyOf(each)) ?? 'stop',
      })),
      (recorded) => {
        setElsewhere(answeredElsewhereText(recorded));
        // 重送的是別人的選擇，打勾跟著換，畫面上看到的就是送出去的。
        if (recorded === undefined) return;
        setPicks(new Map(recorded.map((each) => [keyOf(each), each.choice])));
      },
    );
    // 收下的也解鎖：同一題可能在換手之前又掛上來，面板沒換掉。
    inFlight.current = false;
    setSending(false);
    setError(failed);
  }

  function choices(item: UnknownOutcomeItem, index: number) {
    const name = item.unreadable === true ? '讀不到的紀錄' : `${item.tool}`;
    const offered: readonly UnknownOutcomeChoice[] =
      item.unreadable === true ? ['done', 'stop'] : ['done', 'redo', 'stop'];
    return (
      <div className="flex flex-col gap-2">
        <div className="text-muted-foreground text-tip wrap-anywhere" data-testid="consequences">
          {consequences(item, pending.current.tool).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {offered.map((choice) => {
            const picked = picks.get(keyOf(item)) === choice;
            return (
              <Button
                key={choice}
                type="button"
                variant="outline"
                className="h-11 px-4 data-disabled:opacity-50 lg:h-9"
                disabled={locked}
                focusableWhenDisabled
                aria-pressed={picked}
                {...(many
                  ? { 'aria-label': `${LABELS[choice]}（第 ${index + 1} 筆：${name}）` }
                  : {})}
                onClick={() => void choose(item, choice)}
              >
                {picked && <Check aria-hidden />}
                {LABELS[choice]}
              </Button>
            );
          })}
        </div>
      </div>
    );
  }

  const [only] = pending.items;
  return (
    <div className="flex min-h-0 flex-col" data-testid="unknown-outcome-card">
      <Surface
        tone="stage"
        role="group"
        tabIndex={0}
        aria-label="上一次與眼前的動作"
        className="flex max-h-[40cqb] flex-col gap-4 overflow-auto p-3"
      >
        {pending.items.map((item, index) => (
          <section key={keyOf(item)} className="flex flex-col gap-1.5" data-testid="unknown-item">
            <h3 className="text-body font-medium">
              {many ? `第 ${index + 1} 筆：結果不明` : '上一次：結果不明'}
            </h3>
            <Old item={item} />
            {many && choices(item, index)}
          </section>
        ))}
        <section className="flex flex-col gap-1.5" data-testid="unknown-current">
          <h3 className="text-body font-medium">眼前要做的</h3>
          <Call
            tool={pending.current.tool}
            args={pending.current.arguments}
            {...(pending.current.argumentsTruncated === undefined
              ? {}
              : { truncated: pending.current.argumentsTruncated })}
          />
        </section>
      </Surface>
      {(elsewhere !== undefined || sending || error !== undefined) && (
        <div className="px-3 pt-2 text-body">
          {elsewhere !== undefined && <p>{elsewhere}</p>}
          {sending && <p>送出中…</p>}
          {error !== undefined && (
            <p role="alert" className="text-destructive wrap-anywhere">
              {failureText(error)}
            </p>
          )}
          {error !== undefined && many && pending.items.every((each) => picks.has(keyOf(each))) && (
            <p className="text-muted-foreground text-tip">{RESEND_HINT}</p>
          )}
        </div>
      )}
      {!many && only !== undefined && <div className="p-2">{choices(only, 0)}</div>}
    </div>
  );
}
