/** 圖的設計常數：配色、字級、間距。配色取自 diagram-design v2.6.193（MIT）的預設淺色 skin：paper、paper-2、ink、muted、accent、link 與 series-1…5。字型只用系統字型，不載外部字型。所有類型的排版只讀這一份，換一組值就換整套外觀。 */
export const THEME = {
  paper: '#F5F5F5',
  ink: '#2D3142',
  muted: '#4F5D75',
  line: '#4F5D75',
  grid: '#BFC0C0',
  nodeFill: '#ECECEC',
  accent: '#BF4520',
  series: ['#2E5AA8', '#BF4520', '#7C8F6F', '#5E7A9B', '#B8915A', '#6E6479'],
  fontFamily:
    '"PingFang TC","Noto Sans CJK TC","Noto Sans TC","Microsoft JhengHei",system-ui,-apple-system,"Segoe UI",sans-serif',
  titleSize: 18,
  labelSize: 14,
  smallSize: 12,
  minFontSize: 11,
  margin: 24,
  titleGap: 20,
  nodePadX: 14,
  nodePadY: 10,
  lineHeight: 1.35,
  strokeWidth: 1.5,
  radius: 6,
} as const;

/** 一張圖輸出的 SVG 位元組上限。超過就不畫，由工具回拒絕。 */
export const MAX_SVG_BYTES = 262_144;
