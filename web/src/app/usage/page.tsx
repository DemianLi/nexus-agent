import { useCallback, useEffect, useState } from 'react';

import { DateField } from '@/app/usage/date-field';
import { DEFAULT_DATES, rangeOf } from '@/app/usage/dates';
import { Button } from '@/components/ui/button';
import { listAccounts } from '@/features/account-admin';
import {
  ConversationSearch,
  failureText,
  readSettings,
  SEARCH_COPY,
} from '@/features/conversation-search';

type Settings =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'ready'; readonly timeZone: string };

/** 「使用統計」那一頁的內容。日期放在這一層，頁裡的每一格共用。 */
export function UsagePage({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: typeof globalThis.fetch;
  readonly onSignedOut: () => void;
}) {
  const [settings, setSettings] = useState<Settings>({ kind: 'loading' });
  const [dates, setDates] = useState(DEFAULT_DATES);
  const [accounts, setAccounts] = useState<readonly string[]>([]);
  const load = useCallback(async (): Promise<void> => {
    setSettings({ kind: 'loading' });
    const result = await readSettings(fetch);
    if (result.kind === 'ok') {
      return setSettings({ kind: 'ready', timeZone: result.value.timeZone });
    }
    if (result.failure === 'signed-out') return onSignedOut();
    setSettings({ kind: 'failed', text: failureText(result) });
  }, [fetch, onSignedOut]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    // 只是輸入時的建議，讀不到就沒有建議。
    void listAccounts(fetch).then((result) => {
      if (result.kind === 'ok') setAccounts(result.value.accounts.map(({ id }) => id));
    });
  }, [fetch]);

  if (settings.kind === 'loading') {
    return <p className="p-4 text-tip text-muted-foreground">{SEARCH_COPY.loadingPage}</p>;
  }
  if (settings.kind === 'failed') {
    return (
      <div className="flex flex-col items-start gap-2 p-4">
        <p role="alert" className="text-tip text-destructive">
          {settings.text}
        </p>
        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => void load()}>
          {SEARCH_COPY.retry}
        </Button>
      </div>
    );
  }
  const { timeZone } = settings;
  return (
    <ConversationSearch
      dates={() => rangeOf(dates, timeZone, Date.now())}
      dateField={<DateField choice={dates} timeZone={timeZone} onChange={setDates} />}
      timeZone={timeZone}
      accounts={accounts}
      {...(fetch === undefined ? {} : { fetch })}
      onSignedOut={onSignedOut}
    />
  );
}
