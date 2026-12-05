import { fireEvent, screen } from '@testing-library/react';

export function submitPrompt(text: string): void {
  fireEvent.change(screen.getByLabelText('要說的話'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '送出' }));
}
