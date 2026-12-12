import { useId, type Ref } from 'react';

import { Input } from '@/components/ui/input';

/** 一個欄位：原生 `<label for>` 加 vendor 的 `Input`。觸控目標 44px，1024 以上回 36（§9）。這裡的欄位都是必填。 */
export function Field({
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  inputRef,
  errorId,
  hintId,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: 'text' | 'password';
  readonly autoComplete: string;
  readonly inputRef?: Ref<HTMLInputElement>;
  /** 這一欄出錯時，錯誤那一句的 id；有給就把欄位報成無效。 */
  readonly errorId?: string | undefined;
  /** 解釋這一欄的說明句的 id。 */
  readonly hintId?: string | undefined;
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
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
        className="h-11 lg:h-9"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

/**
 * 表單的失敗訊息。**容器常駐、之後才填字**（§8：連同內容一起掛上去的 live region 報讀器常常不唸）；`role="alert"` 是人剛按下去的
 * 動作失敗了。同一句要再唸一次時，呼叫端在送出那一刻先清空，回應回來才填。
 */
export function FormAlert({ id, message }: { readonly id: string; readonly message?: string }) {
  return (
    <p id={id} role="alert" className="text-tip text-destructive">
      {message ?? ''}
    </p>
  );
}
