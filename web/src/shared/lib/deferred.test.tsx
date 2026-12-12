import { cleanup, render, screen } from '@testing-library/react';
import { lazy } from 'react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeferredPanel, PANEL_LOADING_TEXT, PANEL_LOAD_FAILED_TEXT } from './deferred';

afterEach(cleanup);

describe('延後載入的分頁（#3935）', () => {
  it('抓到之前畫讀取中，抓到畫內容', async () => {
    let arrive: (module: { default: ComponentType }) => void = () => undefined;
    const Body = lazy(
      () => new Promise<{ default: ComponentType }>((resolve) => (arrive = resolve)),
    );
    render(
      <DeferredPanel>
        <Body />
      </DeferredPanel>,
    );
    expect(screen.getByText(PANEL_LOADING_TEXT)).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    arrive({ default: () => <p>到了</p> });
    expect(await screen.findByText('到了')).toBeTruthy();
  });

  it('抓不到就講出來，外面的畫面還在', async () => {
    // React 與 jsdom 會把接住的錯誤印出來。
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Body = lazy(() => Promise.reject(new Error('chunk 不在了')));
    render(
      <>
        <p>外面</p>
        <DeferredPanel>
          <Body />
        </DeferredPanel>
      </>,
    );
    expect(await screen.findByText(PANEL_LOAD_FAILED_TEXT)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('外面')).toBeTruthy();
    quiet.mockRestore();
  });
});
