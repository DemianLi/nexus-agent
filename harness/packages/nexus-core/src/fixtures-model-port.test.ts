/** `fixtures.ts` 的 `fakeModel` 是 `ModelPort`：跑跟其他實作同一組合約。 */

import { AIMessage } from '@langchain/core/messages';
import { describeModelPortContract } from '@nexus/model/src/contract.js';
import type { PortHarness } from '@nexus/model/src/contract.js';

import { fakeModel } from './fixtures.js';

const harness: PortHarness = {
  name: 'core/fixtures.ts 的 fakeModel',
  make(script) {
    const model = fakeModel();
    let requests = 0;
    const reply = new AIMessage({
      content: script.text,
      ...(script.toolCall === undefined
        ? {}
        : {
            tool_calls: [
              {
                id: 'call_1',
                name: script.toolCall.name,
                args: script.toolCall.args,
                type: 'tool_call' as const,
              },
            ],
          }),
    });
    model.respond(() => {
      requests += 1;
      return reply;
    });
    return Promise.resolve({ port: model, requestsSent: () => requests });
  },
};

describeModelPortContract(harness);
