import { fireEvent, screen } from '@testing-library/react';

/** 在輸入框打一行、按送出鈕。 */
export function submitPrompt(text: string): void {
  fireEvent.change(screen.getByLabelText('要說的話'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '送出' }));
}
