import { useId, type Ref } from 'react';

import { Input } from '@/components/ui/input';

export function Field({
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  inputRef,
  errorId,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: 'text' | 'password';
  readonly autoComplete: string;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly errorId?: string | undefined;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-ui font-medium">
        {label}
      </label>
      <Input
        id={id}
        ref={inputRef}
        type={type}
        autoComplete={autoComplete}
        autoCapitalize="none"
        spellCheck={false}
        aria-required
        aria-invalid={errorId === undefined ? undefined : true}
        aria-describedby={errorId}
        className="h-11 lg:h-9"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
