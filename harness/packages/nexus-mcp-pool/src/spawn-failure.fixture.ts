/** 單獨一個行程開一條起不來的 stdio 連線：`node --import tsx <本檔> <command> [cwd]`。行程裡沒有別的東西撐住事件迴圈。 */
import { openClient } from './connection.js';
import { serverConfig } from './server-config.fixture.js';

const [command, cwd] = process.argv.slice(2);

try {
  await openClient(
    serverConfig({
      serverName: 'crm',
      connection: { transport: 'stdio', command: command!, ...(cwd !== undefined && { cwd }) },
    }),
    new Map(),
  );
} catch (error) {
  process.stdout.write((error as Error).message);
}
