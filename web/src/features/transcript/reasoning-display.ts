/**
 * 推理畫多少（#3568）：`full` 是摘要與展開內容；`indicator` 只在想的時候畫「思考中」。只有嵌入版會換
 * （`app/embed/embedded-chat.tsx`，`<nexus-chat reasoning="indicator">`）。這是版面：內容照樣在瀏覽器裡。
 */

import { createContext } from 'react';

export type ReasoningDisplay = 'full' | 'indicator';

export const ReasoningDisplayContext = createContext<ReasoningDisplay>('full');
