// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/** Finds the definition a query names: entity name, class or short class name. */

import { closest } from './closest';
import type { DescribeResult } from './doctrine';
import { shortName } from './model';
import { PhpClasses } from './php-class';
import { describeDalEntity, findDefinitions, type DalOptions } from './shopware-dal';

export async function describeShopwareEntity(
  query: string,
  options: DalOptions
): Promise<DescribeResult> {
  const definitions = findDefinitions(new PhpClasses(options.root));
  const wanted = query.replace(/^\\/, '').toLowerCase();
  let matches = definitions.filter(
    (entry) => entry.entity === wanted || entry.class.toLowerCase() === wanted
  );
  if (!matches.length) {
    matches = definitions.filter((entry) =>
      [wanted, `${wanted}definition`].includes(shortName(entry.class).toLowerCase())
    );
  }

  if (matches.length === 1) {
    return { found: true, entity: await describeDalEntity(matches[0]!, options) };
  }
  if (matches.length) {
    return {
      found: false,
      reason: `"${query}" names more than one definition`,
      matches: matches.map((entry) => entry.class),
    };
  }
  const near = closest(
    query,
    definitions.map((entry) => entry.entity)
  );
  return { found: false, reason: `no entity "${query}"`, matches: near };
}
