import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('design/tokens.css defines canonical --shs-size-target-min: 24px token', () => {
  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, 'design', 'tokens.css'), 'utf8');
  assert.match(tokensCss, /--shs-size-target-min:\s*24px;/);
});

test('src/index.css enforces --shs-size-target-min on .hg-copy-btn, .hg-ref-chip, and .hg-file-tab', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.css'), 'utf8');

  const refChip = css.match(/\.hg-ref-chip\s*\{[^}]*\}/);
  assert.ok(refChip, 'Expected .hg-ref-chip rule');
  assert.match(refChip[0], /min-height:\s*var\(--shs-size-target-min,\s*24px\);/);

  const fileTab = css.match(/\.hg-file-tab\s*\{[^}]*\}/);
  assert.ok(fileTab, 'Expected .hg-file-tab rule');
  assert.match(fileTab[0], /min-height:\s*var\(--shs-size-target-min,\s*24px\);/);

  const copyBtn = css.match(/\.hg-copy-btn\s*\{[^}]*\}/);
  assert.ok(copyBtn, 'Expected .hg-copy-btn rule');
  assert.doesNotMatch(copyBtn[0], /\bheight:\s*22px;/);
  assert.match(copyBtn[0], /min-height:\s*var\(--shs-size-target-min,\s*24px\);/);
  assert.match(copyBtn[0], /min-width:\s*var\(--shs-size-target-min,\s*24px\);/);
});
