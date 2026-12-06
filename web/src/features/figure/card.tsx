/**
 * 回答裡的一張圖（#3302）：畫圖工具的結果直接顯示在那則回答的位置，不必打開預覽面板。
 *
 * - 圖當圖片顯示（`<img>`，見 `figure-view.ts`）：圖照原尺寸顯示（文字固定大小、不放大、不限高），水平置中；比卡片寬才縮到卡片寬，被縮小的圖點一下用對話框看原尺寸。
 * - 右上角選單：複製為圖片、下載 SVG、PNG、JPG。選單鈕的名稱帶圖的標題。
 * - 不能顯示的圖（太大、內容不在白名單）畫成一句話講原因，不留空白。
 * - 內網的 `http://主機:埠` 不是安全來源，瀏覽器不給寫剪貼簿的圖片：講清楚並指到下載，不假裝成功。
 */

import { MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { toast } from 'sonner';

import type { ToolFigure } from '@nexus/wire';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { copyFigureImage, figureBlob, saveBlob } from '@/features/figure/export';
import type { ExportFormat } from '@/features/figure/export';
import { displayOf, figureFileName } from '@/features/figure/figure-view';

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

/** 圖被縮小了嗎（卡片比圖窄）：被縮小的圖才給點開原尺寸。 */
function useShrunk(naturalWidth: number): [RefObject<HTMLImageElement | null>, boolean] {
  const ref = useRef<HTMLImageElement | null>(null);
  const [shrunk, setShrunk] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const measure = (): void => setShrunk(node.clientWidth + 1 < naturalWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [naturalWidth]);
  return [ref, shrunk];
}

function FigureMenu({ figure }: { figure: ToolFigure }) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="bg-background/70 absolute top-1 right-1 size-8"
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
  );
}

function FigureImage({
  figure,
  display,
}: {
  figure: ToolFigure;
  display: { readonly src: string; readonly width: number; readonly height: number };
}) {
  const [zoomed, setZoomed] = useState(false);
  const [ref, shrunk] = useShrunk(display.width);
  const image = (
    <img
      ref={ref}
      src={display.src}
      alt={figure.title}
      width={display.width}
      height={display.height}
      className="bg-(--figure-paper) block h-auto max-w-full rounded-row"
      data-testid="figure-image"
    />
  );
  return (
    <div className="relative mx-auto w-fit max-w-full">
      {shrunk ? (
        <button
          type="button"
          className="block max-w-full cursor-zoom-in text-start"
          aria-label={`看原圖：${figure.title}`}
          onClick={() => setZoomed(true)}
        >
          {image}
        </button>
      ) : (
        image
      )}
      <FigureMenu figure={figure} />
      <Dialog open={zoomed} onOpenChange={setZoomed}>
        <DialogContent className="max-h-[90dvh] max-w-[95vw] overflow-auto">
          <DialogTitle>{figure.title}</DialogTitle>
          <DialogDescription className="sr-only">圖的原尺寸</DialogDescription>
          <img
            src={display.src}
            alt={figure.title}
            width={display.width}
            height={display.height}
            className="bg-(--figure-paper) max-w-none rounded-row"
            data-testid="figure-image-full"
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function FigureCard({ figure }: { figure: ToolFigure }) {
  const display = displayOf(figure);
  return (
    <section
      className="flex min-w-0 flex-col gap-2"
      aria-label={`圖：${figure.title}`}
      data-testid="figure"
    >
      {display.kind === 'image' ? (
        <FigureImage figure={figure} display={display} />
      ) : (
        <>
          <span className="min-w-0 truncate font-medium">{figure.title}</span>
          <p className="text-muted-foreground text-tip" data-testid="figure-withheld">
            {display.reason}
          </p>
        </>
      )}
    </section>
  );
}
