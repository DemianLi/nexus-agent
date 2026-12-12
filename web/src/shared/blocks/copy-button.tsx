/**
 * 一顆複製鈕（[#1305](https://github.com/DemianLi/nexus-agent/issues/1305)）：交付卡片的「複製路徑」、回覆底下的
 * 「複製回覆」、程式碼區塊的「複製程式碼」共用同一套行為與回饋。
 *
 * - 行為走 `copyText`（內網非安全來源沒有 `navigator.clipboard` 時退回 `execCommand`）。
 * - 回饋：成功時圖示換成勾勾 {@link COPIED_MS}、跳一則 toast；寫不進剪貼簿就跳錯誤 toast，請人手動選取。
 *   不另開 live region（§8）：toast 自己會唸。沒有 toast 的畫面（嵌入版）用 {@link CopyFeedbackContext} 換掉這兩則。
 */

import { Check, Copy } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { copyText } from '@/shared/lib/clipboard';
import { cn } from '@/lib/utils';

/** 複製成功的勾勾留多久。 */
export const COPIED_MS = 1500;

interface CopiedNote {
  readonly title: string;
  readonly description?: string;
}

interface FailedNote {
  readonly title: string;
  readonly description: string;
}

/** 複製完怎麼講。勾勾一律換；這裡決定勾勾之外講什麼。 */
export interface CopyFeedback {
  readonly copied: (note: CopiedNote) => void;
  readonly failed: (note: FailedNote) => void;
  /** 勾勾在的期間按鈕叫什麼（`aria-label` 與 `title`）；沒給就不換，由 toast 唸。 */
  readonly copiedLabel?: string;
}

const TOAST_FEEDBACK: CopyFeedback = {
  copied: (note) => {
    if (note.description === undefined) toast(note.title);
    else toast(note.title, { description: note.description });
  },
  failed: (note) => {
    toast.error(note.title, { description: note.description });
  },
};

/** 預設跳 toast。嵌入版的 shadow root 裡沒有 toast，換成講在輸入框底下（`app/embed/embedded-chat.tsx`）。 */
export const CopyFeedbackContext = createContext<CopyFeedback>(TOAST_FEEDBACK);

export function CopyButton({
  text,
  label,
  copied: copiedToast,
  failed,
  className,
}: {
  /** 寫進剪貼簿的字。 */
  readonly text: string;
  /** 按鈕名稱（`aria-label` 與 `title`）。 */
  readonly label: string;
  /** 成功時那則 toast。 */
  readonly copied: CopiedNote;
  /** 寫不進剪貼簿時那則 toast。 */
  readonly failed: FailedNote;
  readonly className?: string;
}) {
  const feedback = useContext(CopyFeedbackContext);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    if (await copyText(text)) {
      clearTimeout(timer.current);
      setCopied(true);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
      feedback.copied(copiedToast);
    } else {
      feedback.failed(failed);
    }
  };
  const name = copied ? (feedback.copiedLabel ?? label) : label;

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn('shrink-0', className)}
      title={name}
      aria-label={name}
      onClick={() => void copy()}
    >
      {copied ? <Check /> : <Copy />}
    </Button>
  );
}
