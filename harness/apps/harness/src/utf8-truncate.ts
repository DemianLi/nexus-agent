const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

export function utf8Head(text: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > max) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

export function utf8Tail(text: string, max: number): string {
  let bytes = 0;
  let start = text.length;
  const chars = [...text];
  for (let at = chars.length - 1; at >= 0; at -= 1) {
    const char = chars[at]!;
    const size = byteLength(char);
    if (bytes + size > max) break;
    bytes += size;
    start -= char.length;
  }
  return text.slice(start);
}
