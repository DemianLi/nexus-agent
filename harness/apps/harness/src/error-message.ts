/** 拿得到就拿 `message`，拿不到就整個轉字串。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
