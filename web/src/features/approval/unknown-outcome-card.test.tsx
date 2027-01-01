import type { PendingUnknownOutcome } from '@nexus/wire';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnknownOutcomeCard } from '@/features/approval/unknown-outcome-card';

const pending: PendingUnknownOutcome = {
  kind: 'unknown_outcome',
  interruptId: 'u',
  namespace: [],
  question: 'q',
  current: { log: 'r', seq: 1, callId: 'c', tool: 't', arguments: '{}' },
  items: [{ log: 's', seq: 0, unreadable: true }],
};

afterEach(cleanup);

describe('UnknownOutcomeCard', () => {
  it('斷線時按鈕鎖住，按了不送', () => {
    const onAnswer = vi.fn(async () => undefined);
    render(<UnknownOutcomeCard pending={pending} busy onAnswer={onAnswer} />);
    const stop = screen.getByRole('button', { name: '停在這裡' });
    expect(stop.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(stop);
    expect(onAnswer).not.toHaveBeenCalled();
  });
});
