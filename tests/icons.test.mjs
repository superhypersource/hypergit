import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');

test('Icons.tsx enforces aria-hidden="true", focusable="false", strokeWidth={1.75}, and default size=16', () => {
  const source = readFileSync(resolve(repoRoot, 'src/components/Icons.tsx'), 'utf8');

  // Verify shared accessibility helper handles decorative default and semantic label mode
  assert.match(source, /'aria-hidden': true/);
  assert.match(source, /focusable: 'false'/);
  assert.match(source, /role: 'img'/);
  assert.match(source, /'aria-label': trimmedLabel/);

  // Verify HypergitLogo preserves brand geometry while supporting aria-hidden default & label
  assert.match(source, /export function HypergitLogo\(\{ label, \.\.\.props \}: HypergitLogoProps\)/);
  assert.match(source, /viewBox="0 0 64 64"/);
  assert.match(source, /stroke="#22D3EE" strokeWidth="3\.2"/);

  // Verify all 9 stroke icon components default to size = 16 and strokeWidth={1.75}
  const strokeIcons = [
    'BranchIcon',
    'DiffIcon',
    'ShieldIcon',
    'McpIcon',
    'TerminalIcon',
    'SearchIcon',
    'PrIcon',
    'CopyIcon',
    'CheckIcon',
  ];
  for (const name of strokeIcons) {
    assert.match(source, new RegExp(`export function ${name}\\(\\{ size = 16, label \\}: IconProps\\)`));
  }

  const strokeWidthMatches = source.match(/strokeWidth=\{1\.75\}/g) ?? [];
  assert.equal(strokeWidthMatches.length, 9, 'All 9 stroke icons must use strokeWidth={1.75}');
  assert.doesNotMatch(source, /strokeWidth="1\.9"|strokeWidth="2\.1"/);
});

test('BranchGraph.tsx marks the decorative commit graph SVG as aria-hidden="true"', () => {
  const source = readFileSync(resolve(repoRoot, 'src/components/BranchGraph.tsx'), 'utf8');
  assert.match(
    source,
    /<svg[\s\S]*?viewBox=\{`0 0 \$\{svgWidth\} \$\{ROW_HEIGHT\}`\}[\s\S]*?aria-hidden="true"[\s\S]*?focusable="false"/,
  );
});
