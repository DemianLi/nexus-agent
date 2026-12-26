import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';

import { ReasoningRow } from '@/shared/blocks/reasoning-row';

afterEach(cleanup);

/**
 * 推理列的轉接層：`{text, running}` → SG 的 `Reasoning`。每一條對到一行接線，拿掉那一行就紅（PR 內文有突變表）。
 * 畫出來的樣子（展開後藏摘要、`white-space`、箭頭、44px、shimmer 的動畫）在 `guard/` 量。
 */

const LONG =
  '\n**First** we list the files.\nThen we read a.txt.\n\n- a.txt\n- b.txt\n\n```\nls\n```\nNow read b.txt.\n';

const row = () => screen.getByTestId('reasoning-row');
const summary = () => row().querySelector('summary')!;
const details = () => row().querySelector('details')!;

describe('內文', () => {
  test('畫成 markdown：有 strong、清單、程式碼區塊，沒有字面的 **', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    const body = row().querySelector('.markdown')!;
    expect(body.querySelector('strong')?.textContent).toBe('First');
    expect(body.querySelectorAll('ul > li')).toHaveLength(2);
    expect(body.querySelector('pre')?.textContent).toContain('ls');
    expect(body.textContent).not.toContain('**');
  });

  test('包一層 whitespace-normal，擋掉 SG 內文框往下繼承的 pre-wrap', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    expect(row().querySelector('.markdown')?.parentElement?.className).toBe('whitespace-normal');
  });

  test('照 SG 一直掛載：收著時內文已經在 DOM 裡', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    expect(details().open).toBe(false);
    expect(row().querySelector('.markdown')).not.toBeNull();
  });
});

describe('標題', () => {
  test('串流中是「思考中」、帶 SG 的 status-shimmer', () => {
    render(<ReasoningRow text={LONG} running />);
    const title = summary().querySelector('span')!;
    expect(title.textContent).toBe('思考中');
    expect(title.classList.contains('status-shimmer')).toBe(true);
  });

  test('講完是「思考過程」、不帶 shimmer', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    const title = summary().querySelector('span')!;
    expect(title.textContent).toBe('思考過程');
    expect(title.classList.contains('status-shimmer')).toBe(false);
  });

  test('給了時長就寫「思考了 X」，寫法同 `durationText`（#3926）', () => {
    render(<ReasoningRow text={LONG} running={false} ms={12_400} />);
    expect(summary().textContent).toBe('思考了 12 秒');
    cleanup();
    render(<ReasoningRow text={LONG} running={false} ms={200} />);
    expect(summary().textContent).toBe('思考了 200 ms');
  });

  test('收合那一列只有標題，不摘要思考內容（#3020）', () => {
    render(<ReasoningRow text={LONG} running />);
    expect(summary().textContent).toBe('思考中');
    cleanup();
    render(<ReasoningRow text={LONG} running={false} />);
    expect(summary().textContent).toBe('思考過程');
  });
});

describe('開關', () => {
  test('點 summary 打開、再點收起', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    expect(details().open).toBe(false);
    fireEvent.click(summary());
    expect(details().open).toBe(true);
    fireEvent.click(summary());
    expect(details().open).toBe(false);
  });

  test('原生 summary，不另加 role、aria-expanded', () => {
    render(<ReasoningRow text={LONG} running={false} />);
    expect(summary().hasAttribute('role')).toBe(false);
    expect(summary().hasAttribute('aria-expanded')).toBe(false);
  });
});
