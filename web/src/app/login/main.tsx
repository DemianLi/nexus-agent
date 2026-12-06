import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { LoginPage } from '@/features/account';
import '@/index.css';
import { applyTheme, readThemePreference } from '@/lib/theme';

// 登入頁（`login.html`）的入口，跟 `main.tsx` 同一層（組裝層）。內嵌腳本已在第一次繪製前套過亮暗，這裡用同一份規則再套一次。
applyTheme(readThemePreference());

const root = document.getElementById('root');
if (!root) {
  throw new Error('找不到 #root 掛載點');
}

createRoot(root).render(
  <StrictMode>
    <LoginPage />
  </StrictMode>,
);
