import { MAX_TOPIC_LABEL_LENGTH } from '@nexus/wire';
import type { TurnTopicAction, TurnTopicList } from '@nexus/wire';
import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Fetch } from '@/features/conversation-search';
import { added, TOPIC_COPY } from '@/features/topic-admin/copy';
import { useTopicAction, type TopicsChange } from '@/features/topic-admin/use-topic-action';

/** 一個名稱欄位與「新增」。加好之後清空，焦點留在欄位，可以接著加下一個。 */
export function AddTopicForm({
  act,
  busy,
  error,
  onEmpty,
  onAdded,
}: {
  readonly act: (action: TurnTopicAction) => Promise<TurnTopicList | undefined>;
  /** 上一個動作還沒好，現在送了不算。 */
  readonly busy: boolean;
  /** 這一欄的錯；有的時候欄位標成不對。 */
  readonly error: string;
  readonly onEmpty: () => void;
  readonly onAdded?: (label: string) => void;
}) {
  const [label, setLabel] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const ids = { input: useId(), error: useId() };
  const submit = async (): Promise<void> => {
    const wanted = label.trim();
    input.current?.focus();
    if (wanted === '') return onEmpty();
    if ((await act({ action: 'add', label: wanted })) === undefined) return;
    setLabel('');
    onAdded?.(wanted);
  };
  return (
    <form
      className="flex flex-col gap-1.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={ids.input} className="text-ui font-medium">
        {TOPIC_COPY.add}
      </label>
      <div className="flex gap-2">
        <Input
          id={ids.input}
          ref={input}
          autoComplete="off"
          maxLength={MAX_TOPIC_LABEL_LENGTH}
          aria-invalid={error === '' ? undefined : true}
          aria-describedby={ids.error}
          className="h-11 min-w-0 flex-1 lg:h-9"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
        <Button
          type="submit"
          variant="outline"
          className="h-11 shrink-0 lg:h-9"
          disabled={busy}
          focusableWhenDisabled
        >
          {TOPIC_COPY.addSubmit}
        </Button>
      </div>
      <p id={ids.error} role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
    </form>
  );
}

/** 單獨擺的「新增標籤」：看著「其他」的題目時，在旁邊加一個。 */
export function AddTopic({
  fetch,
  onChanged,
  onSignedOut,
}: {
  readonly fetch?: Fetch | undefined;
  readonly onChanged: (change: TopicsChange) => void;
  readonly onSignedOut: () => void;
}) {
  const { act, busy, error, setError } = useTopicAction({ fetch, onList: onChanged, onSignedOut });
  const [last, setLast] = useState('');
  return (
    <div className="flex max-w-sm flex-col gap-1.5">
      <AddTopicForm
        act={act}
        busy={busy}
        error={error}
        onEmpty={() => setError(TOPIC_COPY.missing)}
        onAdded={setLast}
      />
      <p aria-live="polite" className="text-tip text-muted-foreground empty:hidden">
        {last === '' || error !== '' ? '' : `${added(last)}${TOPIC_COPY.addedFromOther}`}
      </p>
    </div>
  );
}
