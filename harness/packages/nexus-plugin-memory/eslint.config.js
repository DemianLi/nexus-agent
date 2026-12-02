import { pluginLintConfig } from '@nexus/sdk/lint';

import base from '../../../eslint.config.js';

export default [...base, ...pluginLintConfig];
