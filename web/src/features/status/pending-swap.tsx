/**
 * 換手層（規格 §4.3、§8，#408）：有待決的核准或提問時，面板換掉輸入框。⑨ 的提問面板也掛在這一層。
 *
 * - **輸入框隱藏不卸載**：`hidden`＋`inert`，草稿還在呼叫端的 state 裡、游標與選單也不重來。原型的 `Swap` 會卸載，
 *   不能照抄。
 * - **同時只一個面板、先來先處理**：畫 `pendings` 的第一顆；面板名稱帶跨面板進度「（1／2）」。
 * - **待決由名稱列講**（#3035 結論 D）：看得到的是縮寫（`pendingHead`：種類，核准再接工具名標籤與「・子代理」，最後是進度），
 *   `aria-label` 是狀態列唸的那一句全句（`pendingLabel`），狀態列在待決時只給讀屏。
 * - **是不是同一張卡看中斷 id 加種類**：同一個 id 換了種類、或結果不明換了下一題，照換一張卡處理。
 * - **焦點只在本來會丟掉時才搬**，判斷只寫在這裡：焦點在這一區裡（輸入框要被藏起來、上一張面板被拿掉）或已經掉到
 *   body 時才搬；人在別處看工具卡就不搶，由狀態列唸面板 `aria-label` 那一句。搬到面板時落在面板宣告的位置（`data-pending-focus`，
 *   ⑨ 的當前題），沒有就落在面板本身（`tabIndex=-1`，核准面板不落在按鈕上）；面板收掉時到下一張或回輸入框。
 * - **動效是「換內容」**（§7）：舊的 150 淡出，換過去之後新的 250 長出（`motion-swap`，在 `styles/motion.css`）。
 *   第一次畫出來不動：載入歷史、切換對話不走動效。
 * - **提問面板可以收起，核准面板與計劃審核面板不行**（§4.3，#654 二-Q5）：收起是立即的（照 SG，collapsible 沒有高度動效，#1687），內容**保持掛載**
 *   （答到一半的不丟），收起的同一輪就 `hidden`。Esc＝收起（不是停止），焦點落到展開鈕上（§8）。核准面板 Esc 不做事。
 */

import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { PendingInput } from '@nexus/wire';

import { Chevron } from '@/shared/blocks/chevron';
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { activeElementOf } from '@/shared/lib/active-element';
import { pendingHead, pendingLabel } from '@/features/status/pending-label';
import type { PendingHead } from '@/features/status/pending-label';
import { isPlanReview } from '@/features/plan';

/** 舊的那一邊淡出多久，要等於 `motion.css` 的 `.motion-swap[data-phase='out']`；淡完才換成新的（§7）。 */
const SWAP_OUT_MS = 150;

const COMPOSER = 'composer';

/**
 * 是不是同一張卡：中斷 id 加種類（同一次呼叫的兩種問題共用一個中斷 id，#4789）；結果不明的下一題也共用，再加問題編號。
 */
function panelKey(pending: PendingInput): string {
  const base = `${pending.kind}:${pending.interruptId}`;
  return pending.kind === 'unknown_outcome' ? `${base}:${pending.question}` : base;
}

export function PendingSwap({
  pendings,
  composer,
  composerRef,
  renderPanel,
  renderActions,
  askerOf,
}: {
  readonly pendings: readonly PendingInput[];
  /** 輸入框：沒有待決時畫它，有待決時藏起來。 */
  readonly composer: ReactNode;
  /** 面板收掉、焦點要回輸入框時用。 */
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  /** 面板裡面的東西；外框、名稱與邊框光由這一層畫。 */
  readonly renderPanel: (pending: PendingInput) => ReactNode;
  /** 名稱那一列最右邊的按鈕（提問面板的 ❌）。 */
  readonly renderActions?: (pending: PendingInput) => ReactNode;
  /** 這顆中斷是哪個前景子代理在問；名稱列與狀態列都要講，兩個子代理平行時才分得開。 */
  readonly askerOf?: (pending: PendingInput) => string | undefined;
}) {
  const pending = pendings[0];
  const target = pending === undefined ? COMPOSER : panelKey(pending);
  const [shown, setShown] = useState(target);
  const [swapped, setSwapped] = useState(false);
  const leaving = target !== shown;

  // 淡出那 150ms 裡還要畫舊的那一張，而它可能已經被答掉、不在 `pendings` 裡了。
  const lastShown = useRef<PendingInput | undefined>(undefined);
  const current = pendings.find((item) => panelKey(item) === shown);
  if (current !== undefined) lastShown.current = current;
  const panel = shown === COMPOSER ? undefined : (current ?? lastShown.current);
  const index = panel === undefined ? -1 : pendings.indexOf(panel);
  const position = { index: Math.max(0, index), total: Math.max(1, pendings.length) };
  const asker = panel === undefined ? undefined : askerOf?.(panel);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => {
      setShown(target);
      setSwapped(true);
    }, SWAP_OUT_MS);
    return () => clearTimeout(timer);
  }, [leaving, target]);

  const zone = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const active = activeElementOf(zone.current);
    const lost =
      active === null || active === document.body || (zone.current?.contains(active) ?? false);
    if (!lost) return;
    if (shown === COMPOSER) {
      composerRef.current?.focus();
      return;
    }
    const element = zone.current?.querySelector<HTMLElement>('[data-slot="pending-panel"]');
    (element?.querySelector<HTMLElement>('[data-pending-focus]') ?? element)?.focus();
  }, [shown, composerRef]);

  const phase = leaving ? 'out' : swapped ? 'in' : undefined;
  return (
    <div ref={zone} className="flex min-h-0 flex-col">
      <div className="motion-swap flex min-h-0 flex-col" data-phase={phase}>
        <div hidden={panel !== undefined} inert={panel !== undefined}>
          {composer}
        </div>
        {panel !== undefined && (
          <PendingPanel
            key={panelKey(panel)}
            label={pendingLabel(panel, position, asker)}
            head={pendingHead(panel, position, asker)}
            collapsible={panel.kind === 'question' && !isPlanReview(panel.questions)}
            actions={renderActions?.(panel)}
          >
            {renderPanel(panel)}
          </PendingPanel>
        )}
      </div>
    </div>
  );
}

/** 一個面板：名稱列（brand 點、名稱、收起鈕、呼叫端的按鈕）＋內容。每一顆中斷一個，換顆就重來（收起狀態不帶過去）。 */
function PendingPanel({
  label,
  head,
  collapsible,
  actions,
  children,
}: {
  readonly label: string;
  readonly head: PendingHead;
  readonly collapsible: boolean;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const trigger = useRef<HTMLButtonElement>(null);

  const headRow = (
    <div className="text-muted-foreground flex min-h-11 items-center gap-2 px-3 py-1 text-ui lg:min-h-9">
      <span className="size-1.5 shrink-0 rounded-full bg-(--brand)" aria-hidden />
      <span className="min-w-0 flex-1 truncate" data-testid="pending-head">
        {head.kind}
        {head.tools.map((tool, index) => (
          <span key={`${tool.text}-${index}`}>
            {index === 0 ? ' ' : '、'}
            {tool.code ? <code className="font-mono font-medium">{tool.text}</code> : tool.text}
          </span>
        ))}
        {head.asker !== undefined && `・${head.asker}`}
        {head.position}
      </span>
      {collapsible && (
        <CollapsibleTrigger
          ref={trigger}
          className="hover:bg-muted hover:text-foreground flex size-11 shrink-0 items-center justify-center rounded-md transition-colors duration-150 lg:size-8"
          aria-label={open ? '收起這些問題' : '展開這些問題'}
        >
          <Chevron open={open} />
        </CollapsibleTrigger>
      )}
      {actions}
    </div>
  );

  return (
    <Card
      data-slot="pending-panel"
      tabIndex={-1}
      role="region"
      aria-label={label}
      // 邊框光（§5、§7）：等你處理的整圈呼吸；靜態補償在 `styles/theme.css`。
      className="border-beam gap-0 overflow-y-auto rounded-3xl p-1"
      data-kind="pending"
      data-active="true"
      onKeyDown={(event) => {
        // Esc＝收起，不是停止（§8）；核准面板不做事。
        if (event.key !== 'Escape' || !collapsible || !open) return;
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      {collapsible ? (
        <Collapsible open={open} onOpenChange={setOpen} className="flex min-h-0 flex-col">
          {headRow}
          {/* 內容一直掛著，答到一半的不丟；收起就 `hidden`，不等 Base UI 自己設（#1687 驗收 B3）。 */}
          <CollapsibleContent
            keepMounted
            hidden={!open}
            inert={!open}
            className="flex min-h-0 flex-col overflow-hidden"
          >
            {children}
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <>
          {headRow}
          {children}
        </>
      )}
    </Card>
  );
}
