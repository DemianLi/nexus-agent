import {
  isActiveTopic,
  MAX_LABELS_PER_TURN,
  OTHER_TOPIC_ID,
  TURN_LABEL_STATUSES,
} from '@nexus/wire';
import type { ConversationTurn, TurnLabelStatus, TurnTopic } from '@nexus/wire';
import { Check } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { correctLabel, type Fetch } from '@/features/conversation-search/api';
import {
  FAILURE_TEXT,
  SEARCH_COPY,
  STATUS_LABEL,
  topicName,
} from '@/features/conversation-search/copy';
import { toggled } from '@/features/conversation-search/filter';
import { useEscapeLayer } from '@/shared/lib/escape-layers';

/** 「其他」不能跟別的一起選，選了它就只剩它。 */
export function toggledLabel(list: readonly string[], id: string): readonly string[] {
  if (id === OTHER_TOPIC_ID)
    return toggled(
      list.filter((each) => each === id),
      id,
    );
  return toggled(
    list.filter((each) => each !== OTHER_TOPIC_ID),
    id,
  );
}

/** 更正一題的標籤與答了沒。只能選使用中的標籤；沒動標籤就不送那一格，原本貼著停用的標籤才不會被拿掉。 */
export function LabelEditor({
  threadId,
  turn,
  topics,
  fetch,
  onCancel,
  onSaved,
  onSignedOut,
}: {
  readonly threadId: string;
  readonly turn: ConversationTurn;
  readonly topics: readonly TurnTopic[];
  readonly fetch: Fetch | undefined;
  readonly onCancel: () => void;
  readonly onSaved: (label: NonNullable<ConversationTurn['label']>) => void;
  readonly onSignedOut: () => void;
}) {
  useEscapeLayer(onCancel);
  const offered = [...topics.filter(isActiveTopic).map(({ id }) => id), OTHER_TOPIC_ID];
  const [picked, setPicked] = useState<readonly string[]>(() =>
    (turn.label?.topics ?? []).filter((id) => offered.includes(id)),
  );
  const [touched, setTouched] = useState(false);
  const [status, setStatus] = useState<TurnLabelStatus | undefined>(turn.label?.status);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  const save = async (): Promise<void> => {
    if (busy.current) return;
    if (status === undefined || (picked.length === 0 && (touched || turn.label === undefined))) {
      return setError(SEARCH_COPY.needBoth);
    }
    busy.current = true;
    setSaving(true);
    setError('');
    const result = await correctLabel(
      {
        threadId,
        turnSeq: turn.turnSeq,
        status,
        ...((touched || turn.label === undefined) && { topics: picked as string[] }),
      },
      fetch,
    );
    busy.current = false;
    setSaving(false);
    if (result.kind === 'ok') {
      const { topic, topics: all, status: saved } = result.value;
      return onSaved({ topics: all ?? [topic], status: saved, source: 'correction' });
    }
    if (result.failure === 'signed-out') return onSignedOut();
    setError(
      result.failure === 'not-found'
        ? SEARCH_COPY.correctGone
        : (result.message ??
            (result.failure === 'offline' ? FAILURE_TEXT.offline : SEARCH_COPY.correctFailed)),
    );
  };

  return (
    <div role="group" aria-label={SEARCH_COPY.correct} className="flex flex-col gap-3 py-1">
      <Toggles
        label={`${SEARCH_COPY.topics}（最多 ${String(MAX_LABELS_PER_TURN)} 個）`}
        options={offered.map((id) => ({ value: id, label: topicName(topics, id) }))}
        selected={picked}
        full={picked.length >= MAX_LABELS_PER_TURN}
        onToggle={(id) => {
          setTouched(true);
          setPicked((was) => toggledLabel(was, id));
        }}
      />
      <Toggles
        label={SEARCH_COPY.statuses}
        options={TURN_LABEL_STATUSES.map((value) => ({ value, label: STATUS_LABEL[value] }))}
        selected={status === undefined ? [] : [status]}
        onToggle={(value) => setStatus(value as TurnLabelStatus)}
      />
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
      <div className="flex gap-2">
        <Button
          type="button"
          className="h-11 lg:h-9"
          disabled={saving}
          focusableWhenDisabled
          onClick={() => void save()}
        >
          {SEARCH_COPY.save}
        </Button>
        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={onCancel}>
          {SEARCH_COPY.cancel}
        </Button>
      </div>
    </div>
  );
}

/** 一排可以按下去的選項。`full` 時沒選的按不了（「其他」除外：選它會換掉全部）。 */
function Toggles({
  label,
  options,
  selected,
  full = false,
  onToggle,
}: {
  readonly label: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly selected: readonly string[];
  readonly full?: boolean;
  readonly onToggle: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-ui font-medium">{label}</span>
      <div
        role="group"
        aria-label={label}
        className="flex max-h-48 flex-wrap gap-2 overflow-y-auto"
      >
        {options.map(({ value, label: name }) => {
          const on = selected.includes(value);
          return (
            <Button
              key={value}
              type="button"
              variant={on ? 'secondary' : 'outline'}
              className="h-11 max-w-full lg:h-8"
              aria-pressed={on}
              disabled={full && !on && value !== OTHER_TOPIC_ID}
              onClick={() => onToggle(value)}
            >
              {on && <Check aria-hidden />}
              <span className="truncate">{name}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
