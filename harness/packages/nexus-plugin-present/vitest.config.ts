import { defineConfig } from 'vitest/config';

import { pathsPlugin, tracingEnvSetup } from '../../../vitest.shared.ts';

export default defineConfig({
  plugins: [pathsPlugin()],
  test: {
    setupFiles: [tracingEnvSetup],
  },
});
