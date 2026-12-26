import { useState } from 'react';

/**
 * 表單上的那一個錯誤。`fields` 裡的欄位在錯誤收掉之前拿得到 `alertId`，改了其中任一欄就收掉；`fields` 空的是整張表單的事。
 */
export function useFieldError<K extends string>(alertId: string) {
  const [error, setError] = useState<{ readonly message: string; readonly fields: readonly K[] }>();
  return {
    message: error?.message,
    fail: (message: string, fields: readonly K[] = []) => setError({ message, fields }),
    clear: () => setError(undefined),
    errorIdFor: (field: K) => (error?.fields.includes(field) === true ? alertId : undefined),
    clearOnEdit:
      <V>(field: K, set: (value: V) => void) =>
      (value: V) => {
        set(value);
        setError((current) => (current?.fields.includes(field) === true ? undefined : current));
      },
  };
}
