/**
 * 假的 τ² 那一側：跟 `driver.py` 講同一套協定，一個使用者、兩支工具，判分看有沒有真的取消訂位。
 * CI 沒有 τ² 的 repo 與 venv，轉接層靠它測。
 */
import type { DomainDescription, DriverCommand, DriverMessage, Tau2Driver } from './protocol.js';

export const FIXTURE_DOMAIN: DomainDescription = {
  type: 'domain',
  tools: [
    {
      name: 'get_reservation_details',
      description: 'Get the details of a reservation.',
      parameters: {
        type: 'object',
        properties: { reservation_id: { type: 'string' } },
        required: ['reservation_id'],
      },
      type: 'read',
    },
    {
      name: 'cancel_reservation',
      description: 'Cancel the whole reservation.',
      parameters: {
        type: 'object',
        properties: { reservation_id: { type: 'string' } },
        required: ['reservation_id'],
      },
      type: 'write',
    },
  ],
  policy: '# Fixture Policy\n\nBusiness flights can be cancelled.',
  splits: { train: ['0'], test: ['2'] },
};

export interface FixtureDriver extends Tau2Driver {
  readonly commands: DriverCommand[];
  /** 環境真的執行過的呼叫。 */
  readonly executed: { name: string; arguments: unknown }[];
}

type Transcript = Extract<DriverMessage, { type: 'end' }>['messages'];

/**
 * @param userLines - 使用者照順序說的話；說完就結束對話。
 * @param endAfterCalls - 執行到這麼多支呼叫就直接結束（模擬步數上限）。
 * @param endReason - 使用者的話說完時回的結束原因。
 * @param userToolBeforeLine - 使用者說第幾句（從 0 起）之前先自己呼叫一支工具。τ² 只記進紀錄，不會送給 agent。
 */
export function fixtureDriver(
  userLines: readonly string[],
  endAfterCalls = Number.POSITIVE_INFINITY,
  endReason = 'user_stop',
  userToolBeforeLine?: number,
): FixtureDriver {
  const commands: DriverCommand[] = [];
  const executed: { name: string; arguments: unknown }[] = [];
  const outbox: DriverMessage[] = [];
  const transcript: Transcript = [];
  let lines: string[] = [];
  let taskId = '';

  const finish = (terminationReason: string): void => {
    const cancelled = executed.some((call) => call.name === 'cancel_reservation');
    outbox.push({
      type: 'end',
      taskId,
      terminationReason,
      reward: cancelled ? 1 : 0,
      dbMatch: cancelled,
      messages: [...transcript],
    });
  };
  const speak = (): void => {
    const spoken = userLines.length - lines.length;
    const line = lines.shift();
    if (line === undefined) return finish(endReason);
    if (spoken === userToolBeforeLine) {
      const toolCalls = [{ name: 'user_tool', arguments: {} }];
      transcript.push({ role: 'user', content: null, toolCalls, error: false });
      transcript.push({ role: 'tool', content: 'ok', toolCalls: [], error: false });
    }
    transcript.push({ role: 'user', content: line, toolCalls: [], error: false });
    outbox.push({ type: 'user', content: line });
  };

  return {
    commands,
    executed,
    send(command) {
      commands.push(command);
      if (command.cmd === 'run') {
        taskId = command.taskId;
        lines = [...userLines];
        transcript.length = 0;
        speak();
      } else if (command.cmd === 'reply') {
        transcript.push({
          role: 'assistant',
          content: command.content,
          toolCalls: [],
          error: false,
        });
        speak();
      } else if (command.cmd === 'tool_call') {
        executed.push({ name: command.name, arguments: command.arguments });
        transcript.push({
          role: 'assistant',
          content: null,
          toolCalls: [
            { name: command.name, arguments: command.arguments as Record<string, unknown> },
          ],
          error: false,
        });
        if (executed.length >= endAfterCalls) return finish('max_steps');
        outbox.push({
          type: 'tool_result',
          id: `nexus_${executed.length}`,
          content: `result of ${command.name}`,
          error: false,
        });
      } else if (command.cmd === 'abort') {
        outbox.push({ type: 'error', message: 'aborted' });
      }
    },
    next() {
      const message = outbox.shift();
      return message === undefined
        ? Promise.reject(new Error('假的 τ² 沒有下一則訊息'))
        : Promise.resolve(message);
    },
    close: () => Promise.resolve(),
  };
}
