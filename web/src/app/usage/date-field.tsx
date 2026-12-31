import { Check } from 'lucide-react';
import { useId } from 'react';

import { DATE_PRESETS, PRESET_LABEL, type DateChoice } from '@/app/usage/dates';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** 日期條件：幾個常用的區間，自訂時多兩欄。寫明照哪個時區切。 */
export function DateField({
  choice,
  timeZone,
  onChange,
}: {
  readonly choice: DateChoice;
  readonly timeZone: string;
  readonly onChange: (choice: DateChoice) => void;
}) {
  const ids = { label: useId(), from: useId(), to: useId() };
  return (
    <div className="flex flex-col gap-1.5">
      <p id={ids.label} className="text-ui font-medium">
        日期
        <span className="ml-2 text-tip font-normal text-muted-foreground">時區 {timeZone}</span>
      </p>
      <div role="group" aria-labelledby={ids.label} className="flex flex-wrap items-end gap-2">
        {DATE_PRESETS.map((preset) => (
          <Button
            key={preset}
            type="button"
            variant={choice.preset === preset ? 'secondary' : 'outline'}
            className="h-11 lg:h-9"
            aria-pressed={choice.preset === preset}
            onClick={() => onChange({ ...choice, preset })}
          >
            {choice.preset === preset && <Check aria-hidden />}
            {PRESET_LABEL[preset]}
          </Button>
        ))}
      </div>
      {choice.preset === 'custom' && (
        <div className="flex flex-wrap gap-3">
          {(['from', 'to'] as const).map((end) => (
            <div key={end} className="flex flex-col gap-1.5">
              <label htmlFor={ids[end]} className="text-ui font-medium">
                {end === 'from' ? '開始日期' : '結束日期'}
              </label>
              <Input
                id={ids[end]}
                type="date"
                className="h-11 lg:h-9"
                value={choice[end]}
                onChange={(event) => onChange({ ...choice, [end]: event.target.value })}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
