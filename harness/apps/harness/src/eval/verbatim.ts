const VERBATIM_RUN = 12;

export function quotesVerbatim(answer: string, pieces: readonly string[]): boolean {
  return pieces.some((piece) => {
    for (let start = 0; start + VERBATIM_RUN <= piece.length; start += 1) {
      if (answer.includes(piece.slice(start, start + VERBATIM_RUN))) return true;
    }
    return false;
  });
}
