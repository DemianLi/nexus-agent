/**
 * 回答裡的一張圖（#3302）：畫圖工具的結果直接顯示在那則回答的位置，不必打開預覽面板。
 *
 * - 圖當圖片顯示（`<img>`，見 `figure-view.ts`）：窄螢幕縮到容器寬度，點一下用對話框看原尺寸。
 * - 右上角選單：複製為圖片、下載 SVG、PNG、JPG。選單鈕的名稱帶圖的標題。
 * - 不能顯示的圖（太大、內容不在白名單）畫成一句話講原因，不留空白。
 * - 內網的 `http://主機:埠` 不是安全來源，瀏覽器不給寫剪貼簿的圖片：講清楚並指到下載，不假裝成功。
 */

import { ImageDown, MoreHorizontal } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { ToolFigure } from '@nexus/wire';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { copyFigureImage, figureBlob, saveBlob } from '@/features/figure/export';
import type { ExportFormat } from '@/features/figure/export';
import { displayOf, figureFileName } from '@/features/figure/figure-view';
import { Surface } from '@/shared/blocks/surface';

const FORMAT_LABEL: Readonly<Record<ExportFormat, string>> = {
  svg: 'SVG',
  png: 'PNG',
  jpg: 'JPG',
};

async function download(figure: ToolFigure, format: ExportFormat): Promise<void> {
  if (figure.svg === undefined) return;
  try {
    saveBlob(await figureBlob(figure.svg, format), figureFileName(figure.title, format));
  } catch (error) {
    toast.error(`沒辦法下載 ${FORMAT_LABEL[format]}`, {
      description: error instanceof Error ? error.message : '再按一次試試。',
    });
  }
}

async function copyImage(figure: ToolFigure): Promise<void> {
  if (figure.svg === undefined) return;
  const result = await copyFigureImage(figure.svg);
  if (result === 'ok') toast('已複製圖片', { description: figure.title });
  else if (result === 'unavailable') {
    toast.error('這個網址不能複製圖片', {
      description: '瀏覽器只在 https 或 localhost 開放複製圖片，請改用下載。',
    });
  } else toast.error('沒辦法複製圖片', { description: '請改用下載。' });
}

export function FigureCard({ figure }: { figure: ToolFigure }) {
  const [zoomed, setZoomed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const display = displayOf(figure);
  return (
    <Surface
      as="section"
      tone="stage"
      className="flex min-w-0 flex-col gap-2 p-3"
      aria-label={`圖：${figure.title}`}
      data-testid="figure"
    >
      <div className="flex min-w-0 items-center gap-2">
        <ImageDown className="text-muted-foreground size-5 shrink-0" aria-hidden />
        {display.kind === 'withheld' ? (
          <span className="min-w-0 flex-1 truncate font-medium">{figure.title}</span>
        ) : (
          <span className="flex-1" />
        )}
        {display.kind === 'image' && (
          <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={`「${figure.title}」的選項`}
                />
              }
            >
              <MoreHorizontal aria-hidden />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-44 gap-0 p-1">
              <Button
                type="button"
                variant="ghost"
                className="justify-start"
                onClick={() => {
                  setMenuOpen(false);
                  void copyImage(figure);
                }}
              >
                複製為圖片
              </Button>
              {(['svg', 'png', 'jpg'] as const).map((format) => (
                <Button
                  key={format}
                  type="button"
                  variant="ghost"
                  className="justify-start"
                  onClick={() => {
                    setMenuOpen(false);
                    void download(figure, format);
                  }}
                >
                  下載 {FORMAT_LABEL[format]}
                </Button>
              ))}
            </PopoverContent>
          </Popover>
        )}
      </div>
      {display.kind === 'image' ? (
        <>
          <button
            type="button"
            className="block max-w-full cursor-zoom-in overflow-hidden rounded-row text-start"
            aria-label={`看原圖：${figure.title}`}
            onClick={() => setZoomed(true)}
          >
            <img
              src={display.src}
              alt={figure.title}
              width={display.width}
              height={display.height}
              className="block h-auto max-w-full"
              style={{ maxWidth: `min(100%, ${display.width}px)` }}
              data-testid="figure-image"
            />
          </button>
          <Dialog open={zoomed} onOpenChange={setZoomed}>
            <DialogContent className="max-h-[90dvh] max-w-[95vw] overflow-auto">
              <DialogTitle>{figure.title}</DialogTitle>
              <DialogDescription className="sr-only">圖的原尺寸</DialogDescription>
              <img
                src={display.src}
                alt={figure.title}
                width={display.width}
                height={display.height}
                className="max-w-none"
                data-testid="figure-image-full"
              />
            </DialogContent>
          </Dialog>
        </>
      ) : (
        <p className="text-muted-foreground text-tip" data-testid="figure-withheld">
          {display.reason}
        </p>
      )}
    </Surface>
  );
}
