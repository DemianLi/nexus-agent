export async function untilTurnsEnd(
  events: () => readonly { type: string }[],
  turns: number,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const done = events().filter((e) => e.type === 'turn/end' || e.type === 'turn/failed').length;
    if (done >= turns) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等不到這一輪收尾');
}
