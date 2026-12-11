import type { WireClient } from '@nexus/wire';
import { fireEvent, waitFor, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { fakeClient } from '@/test/app-harness.fixture';

import { defineNexusChat, ELEMENT_NAME } from './nexus-chat-element';

/**
 * 嵌入版的浮層要掛在 shadow root 裡（`PortalContainerContext`，見 `components/ui/portal-container.test.tsx`），掛到
 * `document.body` 就吃不到樣式。dropdown-menu、alert-dialog、sheet 的 vendor 版沒接 `container`，一律掛 body，所以嵌入版
 * 畫面上不能出現它們：這裡把三個模組的每一個元件換成一畫就丟錯的版本，走一遍嵌入版的開場與送出。
 * 只擋得到這條路徑畫得出來的；嵌入版新增會畫出它們的畫面時，這份測試要跟著走到那個畫面。
 */

const BODY_MOUNTED = 'components/ui/(dropdown-menu|alert-dialog|sheet)';

function poisoned<T extends Record<string, unknown>>(module: T, name: string): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(module)) {
    out[key] =
      typeof value === 'function' && /^[A-Z]/u.test(key)
        ? ((() => {
            throw new Error(`嵌入版畫了掛 body 的浮層：${name} 的 ${key}`);
          }) as ComponentType)
        : value;
  }
  return out as T;
}

vi.mock('@/components/ui/dropdown-menu', async (original) =>
  poisoned(await original<Record<string, unknown>>(), 'dropdown-menu'),
);
vi.mock('@/components/ui/alert-dialog', async (original) =>
  poisoned(await original<Record<string, unknown>>(), 'alert-dialog'),
);
vi.mock('@/components/ui/sheet', async (original) =>
  poisoned(await original<Record<string, unknown>>(), 'sheet'),
);

const clients: ReturnType<typeof fakeClient>[] = [];

function createClient(): WireClient {
  const fake = fakeClient([]);
  clients.push(fake);
  return fake.client;
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe(`<nexus-chat> 不畫 ${BODY_MOUNTED}`, () => {
  test('開場到送出一句話，沒有畫到掛 body 的浮層', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    defineNexusChat({ styles: { shadow: '', document: '' }, createClient });
    const element = document.createElement(ELEMENT_NAME);
    document.body.append(element);
    const root = element.shadowRoot;
    if (root === null) throw new Error('沒有 shadow root');
    const view = within(root as unknown as HTMLElement);

    const box = await view.findByRole('textbox', { name: '要說的話' });
    await waitFor(() => expect(clients.at(-1)?.opened.length).toBeGreaterThan(0));
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(view.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(clients.at(-1)?.sent).toEqual(['你好']));

    const thrown = errors.mock.calls
      .flat()
      .map(String)
      .filter((line) => line.includes('掛 body'));
    expect(thrown).toEqual([]);
    errors.mockRestore();
  });
});
