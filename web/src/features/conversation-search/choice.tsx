import { Check } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Chevron } from '@/shared/blocks/chevron';

export interface Option {
  readonly value: string;
  readonly label: string;
}

/** 一個條件：收著時寫選了哪幾個，點開是一串可以複選的。一個都沒選就是不篩。 */
export function Choice({
  label,
  options,
  selected,
  disabled = false,
  onToggle,
}: {
  readonly label: string;
  readonly options: readonly Option[];
  readonly selected: readonly string[];
  readonly disabled?: boolean;
  readonly onToggle: (value: string) => void;
}) {
  const chosen = options.filter(({ value }) => selected.includes(value));
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            className="h-11 max-w-64 lg:h-9"
          />
        }
      >
        <span className="truncate">
          {chosen.length === 0 ? label : `${label}：${chosen.map((each) => each.label).join('、')}`}
        </span>
        <Chevron open />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64">
        <div role="group" aria-label={label} className="flex max-h-72 flex-col overflow-y-auto">
          {options.map(({ value, label: name }) => {
            const on = selected.includes(value);
            return (
              <Button
                key={value}
                type="button"
                variant="ghost"
                className="h-11 shrink-0 justify-between lg:h-9"
                aria-pressed={on}
                onClick={() => onToggle(value)}
              >
                <span className="truncate">{name}</span>
                <Check aria-hidden className={on ? undefined : 'invisible'} />
              </Button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
