/**
 * 宿主頁開給 `<nexus-chat>` 的版面參數（#3568）：三個屬性（`density`、`hide`、`reasoning`）與三個尺寸 token
 * （`--nexus-gutter`、`--nexus-font-size`、`--nexus-approval-max-height`），以及元素自己才有的版面規則（{@link LAYOUT_CSS}）。
 *
 * - 規則只放在這裡、只進 shadow root：獨立頁面與共用元件的樣式不動。
 * - 尺寸 token 照 CSS 繼承直接進 shadow root，宿主頁用自己的 media／container query 換值就生效。寫錯的值在 {@link invalidSizeTokens}
 *   查出來，元素在 `.nexus-root` 上把那一個設成 `initial`，`var()` 就退回預設。不能靠 `var()` 的退路：寫錯的值讓整條宣告失效、不走退路。
 * - 沒設參數時，寬框的每一條都是 `revert-layer`，退回原本的樣式。
 *
 * @module
 */

import type { ReasoningDisplay } from '@/features/transcript';

export const DENSITIES = ['comfortable', 'compact'] as const;
export type Density = (typeof DENSITIES)[number];

export const REASONING_DISPLAYS = [
  'full',
  'indicator',
] as const satisfies readonly ReasoningDisplay[];

export const HIDEABLE = ['new-thread', 'context', 'feedback'] as const;
export type Hideable = (typeof HIDEABLE)[number];

/** 寬度在這以下算窄框，套窄版的留白與表格規則（`docs/web-ui.md` §9）。 */
export const NARROW_BELOW = '480px';

/** 屬性值不在清單上就退回第一個，console 講一聲；沒寫（`null`）直接用第一個。 */
export function parseChoice<T extends string>(
  name: string,
  choices: readonly [T, ...T[]],
  value: string | null,
): T {
  if (value === null) return choices[0];
  const found = choices.find((choice) => choice === value.trim());
  if (found !== undefined) return found;
  console.warn(
    `<nexus-chat> 的 ${name} 要是 ${choices.join('、')} 之一（現在是「${value}」），用預設值 ${choices[0]}。`,
  );
  return choices[0];
}

/** `hide` 是空白分隔的清單：認得的照藏，認不得的各講一聲、不理。 */
export function parseHide(value: string | null): ReadonlySet<Hideable> {
  const hidden = new Set<Hideable>();
  for (const word of (value ?? '').split(/\s+/u).filter((each) => each !== '')) {
    const found = HIDEABLE.find((choice) => choice === word);
    if (found === undefined) {
      console.warn(
        `<nexus-chat> 的 hide 認不得「${word}」（可以放 ${HIDEABLE.join('、')}），不理它。`,
      );
    } else {
      hidden.add(found);
    }
  }
  return hidden;
}

/** 瀏覽器認不認得這個宣告，同 `CSS.supports`。 */
export type Supports = (property: string, value: string) => boolean;

/** 尺寸 token 與驗它的方式：放進它實際會用到的 CSS 位置，瀏覽器認得才收。 */
export const SIZE_TOKENS: readonly {
  readonly property: string;
  readonly accepts: (value: string, supports: Supports) => boolean;
}[] = [
  {
    property: '--nexus-gutter',
    accepts: (value, supports) => !CSS_WIDE.test(value) && supports('padding-left', value),
  },
  {
    property: '--nexus-font-size',
    accepts: (value, supports) => !CSS_WIDE.test(value) && supports('font-size', value),
  },
  {
    property: '--nexus-approval-max-height',
    // 用在 `max()` 裡：關鍵字（`none`、`auto`）放不進去。百分比對著沒有定高的父層，等於沒有上限。
    accepts: (value, supports) =>
      !value.includes('%') && supports('max-height', `max(${value}, 1px)`),
  },
];

const CSS_WIDE = /^(?:inherit|initial|unset|revert|revert-layer)$/iu;

/** 宿主頁寫了、但瀏覽器用不了的那幾個尺寸 token，`[屬性, 值]`。沒寫的不算。 */
export function invalidSizeTokens(
  read: (property: string) => string,
  supports: Supports,
): readonly (readonly [string, string])[] {
  return SIZE_TOKENS.flatMap(({ property, accepts }) => {
    const value = read(property).trim();
    return value === '' || accepts(value, supports) ? [] : [[property, value] as const];
  });
}

/** 核准卡參數區的高度下限：宿主設再小也看得到要核准的內容。框太矮時退回預設的上限。 */
const APPROVAL_FLOOR = 'min(40cqb,6rem)';

const NARROW = `@container nexus (width < ${NARROW_BELOW})`;
const COLUMN = '.nexus-app > div';
const COMPACT = '.nexus-app[data-density="compact"]';
const TRANSCRIPT = '.nexus-app [data-slot="message-scroller-content"]';

/**
 * 元素自己的版面規則，接在建置好的樣式後面、不在任何 layer 裡，蓋得過 Tailwind 的 utility。
 *
 * `--embed-pad`、`--embed-pad-bottom` 是預設留白：寬框的 `comfortable` 不設，退回原本的樣式。
 */
export const LAYOUT_CSS = `
${NARROW}{${COLUMN}{--embed-pad:0.75rem;--embed-pad-bottom:0.5rem}}
${COMPACT} > div{--embed-pad:1rem;--embed-pad-bottom:0.75rem}
${NARROW}{${COMPACT} > div{--embed-pad:0.5rem;--embed-pad-bottom:0.5rem}}
${TRANSCRIPT},
.nexus-app [data-slot="conversation-empty"],
.nexus-app [data-slot="earlier-pager"]{padding-inline:var(--nexus-gutter,var(--embed-pad,revert-layer))}
.nexus-app [data-slot="embed-bottom"]{padding-inline:var(--nexus-gutter,var(--embed-pad-bottom,revert-layer))}
.nexus-app [data-slot="bubble-content"]{--embed-line:calc(var(--nexus-font-size) * 23 / 14);font-size:var(--nexus-font-size,revert-layer);line-height:var(--embed-line,revert-layer)}
.nexus-app [aria-label="要執行的內容"]{max-height:max(var(--nexus-approval-max-height,40cqb),${APPROVAL_FLOOR})}
${NARROW}{.nexus-app .markdown .md-code-short{white-space:nowrap}}
${COMPACT} [data-slot="embed-header"]{padding-top:0.25rem}
${COMPACT} [data-slot="embed-bottom"]{padding-block:0.25rem 0.5rem}
${COMPACT} [data-slot="embed-context"]{margin-bottom:0.25rem}
${COMPACT} [data-slot="message-scroller-content"]{padding-top:0.5rem;gap:0.75rem}
`;
