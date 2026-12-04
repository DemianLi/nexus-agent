import { createContext } from 'react';

export type ReasoningDisplay = 'full' | 'indicator';

export const ReasoningDisplayContext = createContext<ReasoningDisplay>('full');
