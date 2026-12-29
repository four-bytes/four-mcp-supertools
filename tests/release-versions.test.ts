// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #179 — one version everywhere, so a release run proposes the right next one.

import { expect, test } from 'bun:test';
import pkg from '../package.json';
import manifest from '../.release-please-manifest.json';
import plugin from '../claude-plugin/.claude-plugin/plugin.json';

test('release manifest, package and plugin name the same version', () => {
  expect([manifest['.'], plugin.version]).toEqual([pkg.version, pkg.version]);
});
