// 印出一個補結向量「沒接回補結」時算出來的補結種類與呼叫 id：`closers.ts <向量名稱>`。在 harness/apps/harness 底下用 tsx 跑。
import { readFileSync } from 'node:fs';

import {
  bodyOf,
  closersOf,
  type ClosersVectors,
} from '../../../harness/apps/harness/src/session-log-closers-vectors.js';

const path = '../../native/sandbox-spawner/session-log-closers-vectors.json';
const { cases } = JSON.parse(readFileSync(path, 'utf8')) as ClosersVectors;
const body = bodyOf(cases.find((entry) => entry.name === process.argv[2])!);
const lines = closersOf(body.subarray(0, body.lastIndexOf('\n') + 1))
  .trimEnd()
  .split('\n');
for (const line of lines) {
  const event = JSON.parse(line) as { type: string; data: { callId?: string } };
  console.log(event.type, event.data.callId ?? '');
}
