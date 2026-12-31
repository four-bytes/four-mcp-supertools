// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ModuleDefinition } from '../lib/modules/registry';

export const doctrineModule: ModuleDefinition = {
  id: 'doctrine',
  requires: ['symfony'],
  tools: async () => {
    const { entityDescribeTool } = await import('../tools/entity-describe');
    return { entity_describe: entityDescribeTool };
  },
};
