import type { ModelPort } from './port.js';

/** 一個值有沒有 {@link ModelPort} 的三個成員（只看形狀）。 */
export function isModelPort(value: unknown): value is ModelPort {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Record<keyof ModelPort, unknown>>;
  return (
    typeof candidate.streamChunks === 'function' &&
    typeof candidate.describeModel === 'function' &&
    typeof candidate.previewParams === 'function'
  );
}
