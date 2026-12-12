/**
 * 輸入框底下那一排草稿附件：圖畫縮圖、其他檔案畫檔案卡（圖示、檔名、`副檔名 · 大小`），每個都有移除鈕。
 *
 * 一排**在列內橫向捲動**：附件再多也不撐開頁面（375 寬量過），所以外層一定要 `min-w-0`。移除鈕滑鼠移上去、鍵盤聚焦才出現；
 * 沒有滑鼠的裝置（`hover: none`）一直看得到，不然手機上移不掉。點圖的縮圖開原圖（dialog），焦點會還給縮圖。
 * 移除掉帶著焦點的那張卡時，焦點交給旁邊那張的移除鈕（先下一個、再上一個），都沒有就交給呼叫端（輸入框）。
 *
 * 外觀是 solid-glass 的 `attachment`（#1638 PR C，`components/ui/attachment.tsx` 轉出 vendor 版）；這裡只決定放什麼、怎麼互動。
 */

import { FileText, X } from 'lucide-react';
import { useState } from 'react';

import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { attachmentDetail, formatBytes } from '@/features/attachments/attachments';
import type { DraftAttachment } from '@/features/attachments/attachments';
import { uploadView } from '@/features/attachments/upload-state';
import type { UploadStates, UploadView } from '@/features/attachments/upload-state';

/**
 * 上傳中的進度條。`percent` 沒有（瀏覽器不知道總量）就畫不確定長度：整條淡色，不猜百分比。**不加循環動畫**：
 * 動效只能從 `styles/motion.css` 的清單裡挑，清單外的 infinite 動畫過不了 `check-built-css`；
 * 「還在動」由標題的 `shimmer`（vendor `attachment` 的 uploading 狀態用 shadcn 的 `shimmer` utility，reduced-motion 停止規則寫在
 * utility 裡；亮色的亮面由覆寫檔換成次要字色，README 本地修改第 48 條）表達。
 */
function UploadBar({ view, name }: { readonly view: UploadView; readonly name: string }) {
  const indeterminate = view.percent === undefined;
  return (
    <div
      role="progressbar"
      aria-label={`上傳 ${name}`}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(indeterminate ? {} : { 'aria-valuenow': view.percent })}
      aria-valuetext={view.text}
      data-testid="upload-progress"
      className="bg-muted mt-1 h-1 w-full overflow-hidden rounded-full"
    >
      <div
        className={`bg-primary h-full rounded-full ${indeterminate ? 'w-full opacity-40' : 'transition-[width] duration-150'}`}
        style={indeterminate ? undefined : { width: `${view.percent}%` }}
      />
    </div>
  );
}

const REMOVE_SELECTOR = '[data-attachment-action="remove"]';

/** 離 `card` 最近、有移除鈕的鄰居的那顆鈕：先往後找、再往前找。 */
function neighbourRemove(card: Element): HTMLElement | null {
  for (const side of ['nextElementSibling', 'previousElementSibling'] as const) {
    for (let other = card[side]; other !== null; other = other[side]) {
      const button = other.querySelector<HTMLElement>(REMOVE_SELECTOR);
      if (button !== null) return button;
    }
  }
  return null;
}

export function AttachmentRail({
  items,
  onRemove,
  uploads,
  onCancelUpload,
  onFocusFallback,
}: {
  readonly items: readonly DraftAttachment[];
  /** 回 `false`：這次沒有移掉（輸入框鎖住），焦點不搬。 */
  readonly onRemove: (id: string) => boolean | void;
  /** 每張卡的上傳狀態；沒有紀錄的卡照常畫。 */
  readonly uploads?: UploadStates | undefined;
  readonly onCancelUpload?: (() => void) | undefined;
  /** 焦點本來會掉到 body、旁邊又沒有移除鈕可接時叫。 */
  readonly onFocusFallback?: (() => void) | undefined;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  const preview = items.find((item) => item.id === opened);
  if (items.length === 0) return null;

  const remove = (id: string, button: Element) => {
    const card = button.closest('[data-slot="attachment"]');
    const hadFocus = card?.contains(document.activeElement) ?? false;
    if (onRemove(id) === false || card === null || !hadFocus) return;
    // 這時卡還在 DOM 上（state 更新在事件處理完才套用），鄰居的節點之後原樣留著。
    const target = neighbourRemove(card);
    if (target !== null) target.focus();
    else onFocusFallback?.();
  };

  return (
    <>
      <AttachmentGroup
        className="w-full"
        role="group"
        aria-label="附件"
        data-testid="attachment-rail"
      >
        {items.map((item) => {
          const phase = uploads?.get(item.id);
          const view = uploadView(phase, formatBytes);
          const busy = phase?.kind === 'uploading' || phase?.kind === 'done';
          return (
            <Attachment
              key={item.id}
              size="sm"
              className="max-w-56"
              data-testid="draft-attachment"
              data-kind={item.kind}
              {...(phase === undefined || phase.kind === 'done'
                ? {}
                : {
                    state:
                      phase.kind === 'uploading'
                        ? 'uploading'
                        : phase.reason === 'failed'
                          ? 'error'
                          : 'idle',
                  })}
              data-upload={phase?.kind ?? 'none'}
            >
              <AttachmentMedia variant={item.kind === 'image' ? 'image' : 'icon'}>
                {item.kind === 'image' && item.previewUrl !== undefined ? (
                  <button
                    type="button"
                    aria-label={`看原圖：${item.file.name}`}
                    className="size-full cursor-zoom-in focus-visible:-outline-offset-2"
                    onClick={() => setOpened(item.id)}
                  >
                    <img src={item.previewUrl} alt="" className="size-full object-cover" />
                  </button>
                ) : (
                  <FileText aria-hidden />
                )}
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle title={item.file.name}>{item.file.name}</AttachmentTitle>
                <AttachmentDescription>
                  {view?.text ?? attachmentDetail(item.file)}
                </AttachmentDescription>
                {view?.phase === 'uploading' && <UploadBar view={view} name={item.file.name} />}
              </AttachmentContent>
              <AttachmentActions>
                {phase?.kind === 'uploading' ? (
                  // 上傳中不能移除（這一句正在帶著它）；能做的是取消。取消是整句取消，見 `features/attachments/upload-state.ts`。
                  <AttachmentAction
                    type="button"
                    aria-label={`取消上傳 ${item.file.name}`}
                    data-testid="upload-cancel"
                    onClick={() => onCancelUpload?.()}
                  >
                    <X />
                  </AttachmentAction>
                ) : (
                  !busy && (
                    <AttachmentAction
                      type="button"
                      aria-label={`移除 ${item.file.name}`}
                      className="opacity-0 group-hover/attachment:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                      data-attachment-action="remove"
                      onClick={(event) => remove(item.id, event.currentTarget)}
                    >
                      <X />
                    </AttachmentAction>
                  )
                )}
              </AttachmentActions>
            </Attachment>
          );
        })}
      </AttachmentGroup>
      <Dialog open={preview !== undefined} onOpenChange={(open) => !open && setOpened(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogTitle className="truncate">{preview?.file.name}</DialogTitle>
          <DialogDescription className="sr-only">原圖預覽</DialogDescription>
          {preview?.previewUrl !== undefined && (
            <img
              src={preview.previewUrl}
              alt={preview.file.name}
              className="max-h-[70dvh] w-full object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
