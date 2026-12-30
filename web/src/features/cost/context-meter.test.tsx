import type { WireContextPressure } from '@nexus/wire';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ContextMeter } from '@/features/cost/context-meter';
import { BREAKDOWN_OVER_TEXT, NOTE_NONE_ACTIVE } from '@/shared/lib/context-meter-view';
import { axeViolations } from '@/test/axe';

/**
 * 輸入框底列的用量環（#528；#1591 換成 SG 的 `ContextRing`）。比例怎麼算驗在 `shared/lib/context-meter-view.test.ts`；這裡只驗
 * 畫出來的。SG 的環收著時沒有字，所以「約 N%」只在名稱與明細裡。
 */

afterEach(cleanup);

const measure = {
  approxTokens: 5,
  messageCount: 3,
  thresholds: [
    { type: 'tokens', value: 10 },
    { type: 'messages', value: 4 },
  ],
} as const;

/** 環的 Trigger（SG 的 `data-slot="context-ring"`）。 */
function meter() {
  const ring = screen.getByTestId('context-meter').querySelector('[data-slot="context-ring"]');
  if (!(ring instanceof HTMLElement)) throw new Error('找不到環');
  return ring;
}

/** 弧：SG 畫兩個圓，第二個是填色的那段。 */
function arc() {
  const circles = meter().querySelectorAll('circle');
  return circles[circles.length - 1];
}

const AROUND = 2 * Math.PI * 6;

describe('組成三行（#1571 N1193）', () => {
  const parts = () => screen.getAllByTestId('context-meter-part').map((row) => row.textContent);

  it('有 breakdown：三行都在，順序是系統提示、工具定義、對話', () => {
    const breakdown = { systemTokens: 1200, toolsTokens: 3400, messageTokens: 900 };
    render(<ContextMeter pressure={{ measure: { ...measure, approxTokens: 5500, breakdown } }} />);
    fireEvent.click(meter());
    expect(parts()).toEqual(['系統提示約 1.2k', '工具定義約 3.4k', '對話約 900']);
    expect(screen.getByTestId('context-meter-breakdown').textContent).not.toContain(
      BREAKDOWN_OVER_TEXT,
    );
  });

  it('沒有 breakdown：整段不在（舊日誌），不是三個 0', () => {
    render(<ContextMeter pressure={{ measure }} />);
    fireEvent.click(meter());
    expect(screen.queryByTestId('context-meter-breakdown')).toBeNull();
  });

  it('系統加工具比總數大：對話是 0，說明三行相加不等於總數', () => {
    const breakdown = { systemTokens: 4, toolsTokens: 3, messageTokens: 0 };
    render(<ContextMeter pressure={{ measure: { ...measure, breakdown } }} />);
    fireEvent.click(meter());
    expect(parts()).toEqual(['系統提示約 4', '工具定義約 3', '對話約 0']);
    expect(screen.getByTestId('context-meter-breakdown').textContent).toContain(
      BREAKDOWN_OVER_TEXT,
    );
  });
});

describe('比例條的邊界', () => {
  it('系統提示加工具定義剛好等於總數：比例條照畫、沒有「對話」那一段，三行仍寫「對話約 0」、沒有超過說明', () => {
    const breakdown = { systemTokens: 3, toolsTokens: 2, messageTokens: 0 };
    render(
      <ContextMeter
        pressure={{
          measure: { ...measure, thresholds: [{ type: 'tokens', value: 10 }], breakdown },
        }}
      />,
    );
    fireEvent.click(meter());
    const segments = [...screen.getByTestId('context-bar').querySelectorAll('[data-part]')];
    expect(segments.map((node) => node.getAttribute('data-part'))).toEqual([
      'system',
      'tools',
      'free',
    ]);
    expect(screen.getAllByTestId('context-meter-part').at(-1)!.textContent).toBe('對話約 0');
    expect(screen.getByTestId('context-meter-breakdown').textContent).not.toContain(
      BREAKDOWN_OVER_TEXT,
    );
  });
});

describe('用量表（#528）', () => {
  it.each<[string, WireContextPressure | null]>([
    ['一顆都還沒收到', null],
    ['只有 inputTokens（摘要被關掉）', { inputTokens: 7 }],
  ])('%s：不畫', (_name, pressure) => {
    render(<ContextMeter pressure={pressure} />);
    expect(screen.queryByTestId('context-meter')).toBeNull();
  });

  it('收著：只有環，名稱是「對話用量：約 N%，點開看明細」（README 本地修改第 34 條，patch `0008` 的 `label`）', () => {
    render(<ContextMeter pressure={{ measure }} />);
    expect(screen.getByRole('button', { name: '對話用量：約 75%，點開看明細' })).toBe(meter());
    expect(meter().textContent).toBe('');
    // 環填到 75%：SG 的弧長寫成 dasharray 的第一段。
    const [filled] = (arc()?.getAttribute('stroke-dasharray') ?? '').split(' ');
    expect(Number(filled)).toBeCloseTo(AROUND * 0.75);
  });

  it('弧長照無條件捨去的百分比走：75.5% 畫成 75%，SG 的 Math.round 不出現在名稱裡', () => {
    render(
      <ContextMeter
        pressure={{
          measure: {
            approxTokens: 755,
            messageCount: 0,
            thresholds: [{ type: 'tokens', value: 1000 }],
          },
        }}
      />,
    );
    const [filled] = (arc()?.getAttribute('stroke-dasharray') ?? '').split(' ');
    expect(Number(filled)).toBeCloseTo(AROUND * 0.75);
    expect(meter().getAttribute('aria-label')).toBe('對話用量：約 75%，點開看明細');
  });

  it('色階照 SG：70% 以下藍、70% 起琥珀、90% 起 destructive（顏色本身在覆寫檔壓回 token，guard 量）', () => {
    const at = (messageCount: number) =>
      ({
        measure: { approxTokens: 0, messageCount, thresholds: [{ type: 'messages', value: 100 }] },
      }) satisfies WireContextPressure;
    const tone = () => meter().querySelector('svg')?.getAttribute('class') ?? '';
    const { rerender } = render(<ContextMeter pressure={at(69)} />);
    expect(tone()).toContain('text-blue-500');
    rerender(<ContextMeter pressure={at(70)} />);
    expect(tone()).toContain('text-amber-500');
    rerender(<ContextMeter pressure={at(90)} />);
    expect(tone()).toContain('text-destructive');
  });

  it('更新時不唸：沒有 role="status"，也沒有 aria-live', () => {
    const { baseElement } = render(<ContextMeter pressure={{ measure, inputTokens: 1 }} />);
    fireEvent.click(meter());
    expect(baseElement.querySelector('[role="status"]')).toBeNull();
    expect(baseElement.querySelector('[aria-live]')).toBeNull();
  });

  it('hidden 時明細跟著關，回來時不自己打開', () => {
    const { rerender } = render(<ContextMeter pressure={{ measure }} />);
    fireEvent.click(meter());
    expect(screen.queryByRole('dialog')).not.toBeNull();
    rerender(<ContextMeter pressure={{ measure }} hidden />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('context-meter')).toBeNull();
    rerender(<ContextMeter pressure={{ measure }} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('axe：收著與點開（有比例條、沒有會觸發的門檻）都沒有違規', async () => {
    const breakdown = { systemTokens: 1, toolsTokens: 2, messageTokens: 2 };
    const only = { approxTokens: 5, messageCount: 3, breakdown };
    const { baseElement, rerender } = render(
      <ContextMeter
        pressure={{ measure: { ...only, thresholds: [{ type: 'tokens', value: 10 }] } }}
      />,
    );
    expect(await axeViolations(baseElement)).toEqual([]);
    fireEvent.click(meter());
    expect(screen.getByTestId('context-bar').getAttribute('aria-hidden')).toBe('true');
    expect(await axeViolations(baseElement)).toEqual([]);
    rerender(
      <ContextMeter
        pressure={{
          measure: {
            ...only,
            messagesCompactable: false,
            thresholds: [{ type: 'messages', value: 4 }],
          },
        }}
      />,
    );
    expect(await axeViolations(baseElement)).toEqual([]);
  });
});

describe('明細（#4634）', () => {
  const breakdown = { systemTokens: 3100, toolsTokens: 9300, messageTokens: 9500 };
  const open = (measure: NonNullable<WireContextPressure['measure']>) => {
    render(<ContextMeter pressure={{ measure, inputTokens: 12345 }} />);
    fireEvent.click(meter());
  };
  const text = (id: string) => screen.getByTestId(id).textContent;
  const segments = () =>
    [...(screen.queryByTestId('context-bar')?.children ?? [])].map((el) => [
      el.getAttribute('data-part'),
      (el as HTMLElement).style.flexGrow,
    ]);
  const swatches = () =>
    screen
      .getAllByTestId('context-meter-part')
      .flatMap((row) => [...row.querySelectorAll('[aria-hidden="true"]')]);
  const tokens = (approxTokens: number) => ({
    approxTokens,
    messageCount: 3,
    breakdown,
    thresholds: [
      { type: 'tokens', value: 26_000 },
      { type: 'messages', value: 60 },
    ] as const,
  });

  it('欄位名、主數字、比例條、三行、最近那一道；沒有「目前大小」與第二道門檻', () => {
    open(tokens(21_900));
    const dialog = screen.getByRole('dialog', { name: '已使用' });
    expect(text('context-meter-percent')).toBe('約 84%');
    expect(segments()).toEqual([
      ['system', '3100'],
      ['tools', '9300'],
      ['messages', '9500'],
      ['free', '4100'],
    ]);
    expect(screen.getAllByTestId('context-meter-part')).toHaveLength(3);
    expect(swatches()).toHaveLength(3);
    expect(dialog.innerHTML).not.toMatch(/-brand(?![\w])/);
    expect(text('context-meter-limit')).toBe('自動壓縮對話約 22k／26k');
    expect(dialog.textContent).not.toContain('目前大小');
    expect(dialog.textContent).not.toContain('12,345');
    expect(dialog.textContent).not.toContain('3／60');
  });

  it('最近的是訊息則數：主數字照算、寫則數、不畫比例條、三行照列', () => {
    open({ ...tokens(21_900), messageCount: 18, thresholds: [{ type: 'messages', value: 20 }] });
    expect(text('context-meter-percent')).toBe('約 90%');
    expect(text('context-meter-limit')).toContain('18／20 則');
    expect(screen.queryByTestId('context-bar')).toBeNull();
    expect(screen.getAllByTestId('context-meter-part')).toHaveLength(3);
    // 沒有比例條就沒有色塊。
    expect(swatches()).toHaveLength(0);
  });

  it('系統提示加工具定義超過總數：不畫比例條，留說明', () => {
    open(tokens(12_000));
    expect(screen.queryByTestId('context-bar')).toBeNull();
    expect(text('context-meter-breakdown-note')).toBe(BREAKDOWN_OVER_TEXT);
    expect(screen.getAllByTestId('context-meter-part')).toHaveLength(3);
  });

  it('沒有組成：不畫比例條與三行', () => {
    open({ ...tokens(21_900), breakdown: undefined });
    expect(text('context-meter-percent')).toBe('約 84%');
    expect(screen.queryByTestId('context-bar')).toBeNull();
    expect(screen.queryByTestId('context-meter-part')).toBeNull();
  });

  it('門檻都不會觸發：主數字是「—」、不畫比例條、最後一行不寫「自動壓縮對話」與數字', () => {
    open({
      ...tokens(21_900),
      messageCount: 70,
      messagesCompactable: false,
      thresholds: [{ type: 'messages', value: 60 }],
    });
    expect(text('context-meter-percent')).toBe('—');
    expect(screen.queryByTestId('context-bar')).toBeNull();
    expect(text('context-meter-limit')).toBe(NOTE_NONE_ACTIVE);
    expect(screen.getByRole('dialog').textContent).not.toContain('自動壓縮對話約');
  });

  it('超過門檻：主數字停在 100、比例條沒有「剩下的」', () => {
    open(tokens(30_000));
    expect(text('context-meter-percent')).toBe('約 100%');
    expect(segments().map(([part]) => part)).toEqual(['system', 'tools', 'messages']);
  });
});
