import { useId, type Ref } from 'react';

import { Input } from '@/components/ui/input';

/** 一個欄位：原生 `<label for>` 加 vendor 的 `Input`。觸控目標 44px，1024 以上回 36（§9）。 */
export function Field({
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  inputRef,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: 'text' | 'password';
  readonly autoComplete: string;
  readonly inputRef?: Ref<HTMLInputElement>;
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
        className="h-11 lg:h-9"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
