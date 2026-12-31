// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ModuleDefinition } from '../lib/modules/registry';

export const doctrineModule: ModuleDefinition = {
  id: 'doctrine',
  requires: ['symfony'],
  tools: async (ctx) => {
    const { createEntityDescribeTool } = await import('../tools/entity-describe');
    const shopware = ctx.modules.includes('shopware');
    return { entity_describe: createEntityDescribeTool({ shopware }) };
  },
};
