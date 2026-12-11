#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronizes design/tokens.json -> design/tokens.css and src/core/tokens.generated.ts.
// Run with --check to verify zero drift without writing files.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const TOKENS_JSON_PATH = resolve(ROOT, 'design/tokens.json');
const TOKENS_CSS_PATH = resolve(ROOT, 'design/tokens.css');
const TOKENS_TS_PATH = resolve(ROOT, 'src/core/tokens.generated.ts');

const checkOnly = process.argv.includes('--check');

function buildCss(tokens) {
  const { surface, border, glow, text, accent } = tokens.color;
  const { typography, radius, layout } = tokens;

  return [
    `/* hypergit Obsidian Design Tokens — ${tokens.meta.license} (${tokens.meta.organization}) */`,
    '/* AUTO-GENERATED from design/tokens.json via scripts/sync-tokens.mjs — do not edit manually */',
    ':root {',
    `  --hg-bg-void: ${surface.void};`,
    `  --hg-bg-base: ${surface.base};`,
    `  --hg-bg-elevated: ${surface.elevated};`,
    `  --hg-bg-interactive: ${surface.interactive};`,
    `  --hg-bg-terminal: ${surface.terminal};`,
    `  --hg-bg-overlay: ${surface.overlay};`,
    `  --hg-bg-glass: ${surface.glass};`,
    '',
    `  --hg-border-subtle: ${border.subtle};`,
    `  --hg-border-default: ${border.default};`,
    `  --hg-border-strong: ${border.strong};`,
    `  --hg-border-focus: ${border.focus};`,
    '',
    `  --hg-glow-cyan: ${glow.cyan};`,
    `  --hg-glow-violet: ${glow.violet};`,
    `  --hg-glow-emerald: ${glow.emerald};`,
    '',
    `  --hg-text-primary: ${text.primary};`,
    `  --hg-text-secondary: ${text.secondary};`,
    `  --hg-text-muted: ${text.muted};`,
    `  --hg-text-dim: ${text.dim};`,
    `  --hg-text-code: ${text.code};`,
    `  --hg-text-danger: ${text.danger};`,
    `  --hg-text-violet-light: ${text.violetLight};`,
    '',
    `  --hg-cyan: ${accent.cyan};`,
    `  --hg-cyan-soft: ${accent.cyanSoft};`,
    `  --hg-cyan-border: ${accent.cyanBorder};`,
    `  --hg-emerald: ${accent.emerald};`,
    `  --hg-emerald-soft: ${accent.emeraldSoft};`,
    `  --hg-emerald-border: ${accent.emeraldBorder};`,
    `  --hg-rose: ${accent.rose};`,
    `  --hg-rose-soft: ${accent.roseSoft};`,
    `  --hg-rose-border: ${accent.roseBorder};`,
    `  --hg-amber: ${accent.amber};`,
    `  --hg-amber-soft: ${accent.amberSoft};`,
    `  --hg-amber-border: ${accent.amberBorder};`,
    `  --hg-violet: ${accent.violet};`,
    `  --hg-violet-soft: ${accent.violetSoft};`,
    `  --hg-violet-border: ${accent.violetBorder};`,
    '',
    `  --hg-font-sans: ${typography.sans};`,
    `  --hg-font-mono: ${typography.mono};`,
    '',
    `  --hg-radius-xs: ${radius.xs};`,
    `  --hg-radius-sm: ${radius.sm};`,
    `  --hg-radius-md: ${radius.md};`,
    `  --hg-radius-lg: ${radius.lg};`,
    `  --hg-radius-pill: ${radius.pill};`,
    '',
    `  --hg-topbar-height: ${layout.topbarHeight};`,
    `  --hg-statusbar-height: ${layout.statusbarHeight};`,
    `  --hg-pane-min-width: ${layout.paneMinWidth};`,
    '}',
    ''
  ].join('\n');
}

function buildTs(tokens) {
  const lanes = tokens.color.graphLanes.map((hex) => `  '${hex}'`).join(',\n');

  return [
    '// SPDX-License-Identifier: AGPL-3.0-or-later',
    '// AUTO-GENERATED from design/tokens.json via scripts/sync-tokens.mjs — do not edit manually.',
    '',
    'export const GRAPH_LANE_COLORS = [',
    lanes,
    '] as const;',
    '',
    'export const LAYOUT_TOKENS = {',
    `  topbarHeight: '${tokens.layout.topbarHeight}',`,
    `  statusbarHeight: '${tokens.layout.statusbarHeight}',`,
    `  paneMinWidth: '${tokens.layout.paneMinWidth}'`,
    '} as const;',
    ''
  ].join('\n');
}

const raw = readFileSync(TOKENS_JSON_PATH, 'utf8');
const tokens = JSON.parse(raw);

const nextCss = buildCss(tokens);
const nextTs = buildTs(tokens);

if (checkOnly) {
  const drifts = [];

  let currentCss = '';
  try {
    currentCss = readFileSync(TOKENS_CSS_PATH, 'utf8');
  } catch {
    drifts.push('design/tokens.css is missing');
  }
  if (currentCss && currentCss !== nextCss) {
    drifts.push('design/tokens.css is out of sync with design/tokens.json');
  }

  let currentTs = '';
  try {
    currentTs = readFileSync(TOKENS_TS_PATH, 'utf8');
  } catch {
    drifts.push('src/core/tokens.generated.ts is missing');
  }
  if (currentTs && currentTs !== nextTs) {
    drifts.push('src/core/tokens.generated.ts is out of sync with design/tokens.json');
  }

  if (drifts.length > 0) {
    console.error('Design token drift detected:');
    for (const msg of drifts) {
      console.error(`  - ${msg}`);
    }
    console.error('Run `npm run tokens:sync` to regenerate token outputs.');
    process.exit(1);
  }

  console.log('Design tokens are in sync (design/tokens.json -> design/tokens.css, src/core/tokens.generated.ts).');
} else {
  writeFileSync(TOKENS_CSS_PATH, nextCss, 'utf8');
  writeFileSync(TOKENS_TS_PATH, nextTs, 'utf8');
  console.log('Synced design/tokens.json -> design/tokens.css and src/core/tokens.generated.ts.');
}
