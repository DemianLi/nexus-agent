import type { LabelBackfillCommand, LabelBackfillStatus } from '@nexus/wire';
import { useCallback, useEffect, useRef, useState } from 'react';

import { failureText, type Fetch } from '@/features/conversation-search';
import { commandBackfill, readBackfill } from '@/features/topic-admin/api';
import { BACKFILL_COPY } from '@/features/topic-admin/copy';
import { SETTLE_MS } from '@/features/topic-admin/use-topic-action';

/** 在做的時候隔多久問一次進度。 */
export const BACKFILL_POLL_MS = 1_000;

const REFUSED: Readonly<Record<string, string>> = {
  disabled: BACKFILL_COPY.disabled,
  busy: BACKFILL_COPY.busy,
  changed: BACKFILL_COPY.changed,
  nothing: BACKFILL_COPY.nothing,
  not_running: BACKFILL_COPY.gone,
  not_ready: BACKFILL_COPY.notReady,
  unavailable: BACKFILL_COPY.refused,
};

export interface Backfill {
  /** 還沒讀到是 `undefined`。 */
  readonly status: LabelBackfillStatus | undefined;
  readonly error: string;
  /** 正在送開始或停止。 */
  readonly pending: 'start' | 'stop' | undefined;
  /** 正在送，或剛送完（{@link SETTLE_MS}）：開始與停止是同一個位置的鈕，連按兩下不能變成開始又停，所以兩顆都要跟著停用。 */
  readonly busy: boolean;
  readonly command: (command: LabelBackfillCommand) => Promise<void>;
  /** 再問一次現在的進度。 */
  readonly reload: () => void;
}

/**
 * 整台那一份補貼的進度，一律向 server 問，所以關掉網頁再開、別人開始的都看得到。在做的時候一直問，換到別的分頁也問；
 * 沒在做的時候不問，由畫面在數字更新時叫 `reload`。
 *
 * @param onEnded - 看著的那一份做完或停了，或剛剛送的開始被拒、題數變了：畫面上的數字舊了。
 */
export function useBackfill({
  fetch,
  onEnded,
  onSignedOut,
}: {
  readonly fetch?: Fetch | undefined;
  readonly onEnded: () => void;
  readonly onSignedOut: () => void;
}): Backfill {
  const [status, setStatus] = useState<LabelBackfillStatus>();
  /** 開始或停止沒做成的原因：留到下一次按，或那一份結束。重讀進度不會把它洗掉。 */
  const [refused, setRefused] = useState('');
  const [unread, setUnread] = useState('');
  const [pending, setPending] = useState<Backfill['pending']>();
  const [busy, setBusy] = useState(false);
  const latest = useRef({ onEnded, onSignedOut });
  useEffect(() => {
    latest.current = { onEnded, onSignedOut };
  });
  /** 看著在做的是哪一份。 */
  const watching = useRef<string>(undefined);
  /** 送出開始或停止之後才回來的舊進度不算。 */
  const turn = useRef(0);
  const accept = useCallback((next: LabelBackfillStatus): void => {
    setStatus(next);
    const { job } = next;
    if (job?.state === 'running') {
      watching.current = job.id;
    } else if (watching.current !== undefined) {
      watching.current = undefined;
      setRefused('');
      latest.current.onEnded();
    }
  }, []);

  const ask = useCallback(async (): Promise<void> => {
    const mine = turn.current;
    const result = await readBackfill(fetch);
    if (mine !== turn.current) return;
    if (result.kind === 'ok') {
      setUnread('');
      return accept(result.value);
    }
    if (result.failure === 'signed-out') return latest.current.onSignedOut();
    setUnread(failureText(result));
  }, [fetch, accept]);
  const reload = useCallback(() => void ask(), [ask]);

  const running = status?.job?.state === 'running';
  useEffect(() => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout>;
    let current = true;
    const next = (): void => {
      timer = setTimeout(() => {
        void ask().then(() => {
          if (current) next();
        });
      }, BACKFILL_POLL_MS);
    };
    next();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [running, ask]);

  const command = async (wanted: LabelBackfillCommand): Promise<void> => {
    setBusy(true);
    setPending(wanted.action);
    setRefused('');
    turn.current += 1;
    const result = await commandBackfill(wanted, fetch);
    turn.current += 1;
    setPending(undefined);
    setTimeout(() => setBusy(false), SETTLE_MS);
    if (result.kind === 'ok') return accept(result.value);
    if (result.failure === 'signed-out') return latest.current.onSignedOut();
    const { error: code = '', status: now } = (result.body ?? {}) as {
      readonly error?: string;
      readonly status?: LabelBackfillStatus;
    };
    setRefused(REFUSED[code] ?? failureText(result));
    if (now !== undefined) accept(now);
    else if (code === 'changed' || code === 'nothing') latest.current.onEnded();
  };
  return { status, error: refused === '' ? unread : refused, pending, busy, command, reload };
}
