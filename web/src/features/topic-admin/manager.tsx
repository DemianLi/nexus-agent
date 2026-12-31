import { isActiveTopic, MAX_TOPIC_LABEL_LENGTH } from '@nexus/wire';
import type { TurnTopic, TurnTopicAction, TurnTopicList } from '@nexus/wire';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { failureText, readTopics, type Fetch } from '@/features/conversation-search';
import { AddTopicForm } from '@/features/topic-admin/add-topic';
import { mergedInto, mergeInto, TOPIC_COPY } from '@/features/topic-admin/copy';
import { useSettled } from '@/features/topic-admin/use-settled';
import { useTopicAction, type TopicsChange } from '@/features/topic-admin/use-topic-action';

interface Shared {
  readonly fetch?: Fetch | undefined;
  readonly onChanged: (change: TopicsChange) => void;
  readonly onSignedOut: () => void;
}

/** 「管理標籤」的鈕與它打開的對話框。每次打開都重讀。 */
export function TopicManager(shared: Shared) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={button}
        type="button"
        variant="outline"
        className="h-11 lg:h-9"
        onClick={() => setOpen(true)}
      >
        {TOPIC_COPY.manage}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          finalFocus={button}
          className="flex max-h-[calc(100svh-2rem)] flex-col sm:max-w-2xl"
        >
          <DialogHeader>
            <DialogTitle>{TOPIC_COPY.manage}</DialogTitle>
          </DialogHeader>
          <TopicPanel {...shared} />
        </DialogContent>
      </Dialog>
    </>
  );
}

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'ready'; readonly list: TurnTopicList };

function TopicPanel({ fetch, onChanged, onSignedOut }: Shared) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  const load = useCallback(async (): Promise<void> => {
    setLoaded({ kind: 'loading' });
    const result = await readTopics(fetch);
    if (result.kind === 'ok') return setLoaded({ kind: 'ready', list: result.value });
    if (result.failure === 'signed-out') return onSignedOut();
    setLoaded({ kind: 'failed', text: failureText(result) });
  }, [fetch, onSignedOut]);
  useEffect(() => {
    void load();
  }, [load]);
  if (loaded.kind === 'loading') {
    return <p className="text-tip text-muted-foreground">{TOPIC_COPY.loading}</p>;
  }
  if (loaded.kind === 'failed') {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-tip text-destructive">
          {loaded.text}
        </p>
        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => void load()}>
          {TOPIC_COPY.retry}
        </Button>
      </div>
    );
  }
  return (
    <TopicEditor
      list={loaded.list}
      fetch={fetch}
      onChanged={(change) => {
        setLoaded({ kind: 'ready', list: change.list });
        onChanged(change);
      }}
      onSignedOut={onSignedOut}
    />
  );
}

/** 使用中的在前，再來是併掉的、停用的；同一種照清單的先後。 */
const rank = (topic: TurnTopic): number =>
  isActiveTopic(topic) ? 0 : topic.mergedInto !== undefined ? 1 : 2;

type Editing = { readonly id: string; readonly how: 'rename' | 'merge' } | undefined;

function TopicEditor({
  list,
  fetch,
  onChanged,
  onSignedOut,
}: Shared & { readonly list: TurnTopicList }) {
  const [editing, setEditing] = useState<Editing>();
  const [notice, setNotice] = useState('');
  /** 錯是哪裡來的：新增那一欄，或下面某一列。 */
  const [from, setFrom] = useState<'add' | 'row'>('add');
  const { act, error, setError } = useTopicAction({ fetch, onList: onChanged, onSignedOut });
  const send =
    (source: 'add' | 'row') =>
    async (action: TurnTopicAction): Promise<TurnTopicList | undefined> => {
      setFrom(source);
      setNotice('');
      const next = await act(action);
      // 中間多跳了版本：別人也改過，這次的改動套在他改完的上面。
      if (next !== undefined && next.version !== list.version + 1) setNotice(TOPIC_COPY.changed);
      return next;
    };
  const rowAct = async (action: TurnTopicAction): Promise<void> => {
    if ((await send('row')(action)) !== undefined) setEditing(undefined);
  };
  const { topics } = list;
  // 會讓列移動的：清單換了、展開或收起、上面多一行錯。
  const settled = useSettled(
    [list.version, editing?.id, editing?.how, error].map(String).join('\n'),
  );
  return (
    <div className="flex min-h-0 flex-col gap-4">
      <AddTopicForm
        act={send('add')}
        error={from === 'add' ? error : ''}
        onEmpty={() => {
          setFrom('add');
          setError(TOPIC_COPY.missing);
        }}
      />
      <p aria-live="polite" className="text-tip text-muted-foreground empty:hidden">
        {notice}
      </p>
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {from === 'row' ? error : ''}
      </p>
      <ul
        role="list"
        aria-label={TOPIC_COPY.list}
        className="flex min-h-0 flex-col divide-y overflow-y-auto"
      >
        {topics
          .toSorted((a, b) => rank(a) - rank(b))
          .map((topic) => (
            <TopicRow
              key={topic.id}
              topic={topic}
              topics={topics}
              settled={settled}
              editing={editing?.id === topic.id ? editing.how : undefined}
              onEdit={(how) => {
                setError('');
                setEditing(how === undefined ? undefined : { id: topic.id, how });
              }}
              onAct={(action) => void rowAct(action)}
            />
          ))}
      </ul>
    </div>
  );
}

function TopicRow({
  topic,
  topics,
  settled,
  editing,
  onEdit,
  onAct,
}: {
  readonly topic: TurnTopic;
  readonly topics: readonly TurnTopic[];
  /** 剛換過位置時不收：見 {@link useSettled}。 */
  readonly settled: boolean;
  readonly editing: 'rename' | 'merge' | undefined;
  readonly onEdit: (how: 'rename' | 'merge' | undefined) => void;
  readonly onAct: (action: TurnTopicAction) => void;
}) {
  const row = useRef<HTMLLIElement>(null);
  const { label, disabled } = topic;
  const target = topics.find(({ id }) => id === topic.mergedInto);
  const active = isActiveTopic(topic);
  // 有別的併進來的，停用與合併都要先解除那些：不給按。
  const hasMerged = topics.some(({ mergedInto: into }) => into === topic.id);
  const button = (text: string, onClick: () => void, more: { expanded?: boolean } = {}) => (
    <Button
      type="button"
      variant="outline"
      className="h-11 lg:h-9"
      aria-label={`${text} ${label}`}
      disabled={!settled}
      focusableWhenDisabled
      {...(more.expanded !== undefined && { 'aria-expanded': more.expanded })}
      onClick={onClick}
    >
      {text}
    </Button>
  );
  const toggle = (how: 'rename' | 'merge') => () => onEdit(editing === how ? undefined : how);
  const act = (action: TurnTopicAction): void => {
    // 按的那顆鈕做完可能就不在了，焦點先放到這一列。
    row.current?.focus();
    onAct(action);
  };
  return (
    <li ref={row} tabIndex={-1} className="flex flex-col gap-3 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="min-w-0 text-ui font-medium break-words">{label}</span>
          {disabled === true && <Badge variant="outline">{TOPIC_COPY.disabled}</Badge>}
          {target !== undefined && <Badge variant="secondary">{mergedInto(target.label)}</Badge>}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {button(TOPIC_COPY.rename, toggle('rename'), { expanded: editing === 'rename' })}
          {active &&
            !hasMerged &&
            button(TOPIC_COPY.merge, toggle('merge'), { expanded: editing === 'merge' })}
          {active &&
            !hasMerged &&
            button(TOPIC_COPY.disable, () => act({ action: 'disable', topic }))}
          {topic.mergedInto !== undefined &&
            button(TOPIC_COPY.unmerge, () => act({ action: 'unmerge', topic }))}
          {disabled === true && button(TOPIC_COPY.restore, () => act({ action: 'restore', topic }))}
        </div>
      </div>
      {editing === 'rename' && (
        <Rename
          label={label}
          onCancel={() => {
            row.current?.focus();
            onEdit(undefined);
          }}
          onSave={(next) => onAct({ action: 'rename', topic, label: next })}
        />
      )}
      {editing === 'merge' && (
        <MergeTargets
          label={label}
          settled={settled}
          targets={topics.filter((each) => each.id !== topic.id && isActiveTopic(each))}
          onPick={(into) => act({ action: 'merge', topic, into })}
        />
      )}
    </li>
  );
}

function Rename({
  label,
  onSave,
  onCancel,
}: {
  readonly label: string;
  readonly onSave: (label: string) => void;
  readonly onCancel: () => void;
}) {
  const [value, setValue] = useState(label);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  return (
    <form
      className="flex flex-wrap gap-2"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const wanted = value.trim();
        if (wanted === '' || wanted === label) return onCancel();
        onSave(wanted);
      }}
    >
      <Input
        ref={input}
        aria-label={TOPIC_COPY.name}
        autoComplete="off"
        maxLength={MAX_TOPIC_LABEL_LENGTH}
        className="h-11 min-w-40 flex-1 lg:h-9"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button type="submit" className="h-11 lg:h-9">
        {TOPIC_COPY.save}
      </Button>
      <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={onCancel}>
        {TOPIC_COPY.cancel}
      </Button>
    </form>
  );
}

function MergeTargets({
  label,
  settled,
  targets,
  onPick,
}: {
  readonly label: string;
  readonly settled: boolean;
  readonly targets: readonly TurnTopic[];
  readonly onPick: (into: TurnTopic) => void;
}) {
  const id = useId();
  if (targets.length === 0) {
    return <p className="text-tip text-muted-foreground">{TOPIC_COPY.noTarget}</p>;
  }
  return (
    <div className="flex flex-col gap-1.5">
      <span id={id} className="text-tip text-muted-foreground">
        {mergeInto(label)}
      </span>
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-2">
        {targets.map((into) => (
          <Button
            key={into.id}
            type="button"
            variant="secondary"
            className="h-11 max-w-full lg:h-9"
            disabled={!settled}
            focusableWhenDisabled
            onClick={() => onPick(into)}
          >
            <span className="truncate">{into.label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}
