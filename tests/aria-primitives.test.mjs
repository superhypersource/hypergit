import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('AriaPrimitives implements WAI-ARIA tabs, toggle button, and live status contracts', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'AriaPrimitives.tsx'), 'utf8');
  for (const token of [
    'role="tablist"',
    'role="tab"',
    'role="tabpanel"',
    'aria-selected={isSelected}',
    'aria-controls={getPanelId(value)}',
    'aria-labelledby={getTabId(value)}',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'aria-pressed={pressed}',
    'role="status"',
    'aria-live={politeness}',
  ]) {
    assert.ok(src.includes(token), `AriaPrimitives.tsx missing ${token}`);
  }
});

test('all 5 HyperGit tab switchers and 3 toggle controls use AriaPrimitives', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'App.tsx'), 'utf8');
  const connectSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'ConnectGitModal.tsx'), 'utf8');
  const tuiSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'TuiMirror.tsx'), 'utf8');
  const diffSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'DiffViewer.tsx'), 'utf8');
  const mcpSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'components', 'McpConsoleView.tsx'), 'utf8');

  // 5 tab switchers
  assert.ok((appSrc.match(/<TabList\b/g) || []).length >= 2, 'App.tsx must have workbench and mobile TabLists');
  assert.ok(connectSrc.includes('<TabList'), 'ConnectGitModal.tsx must use TabList');
  assert.ok(tuiSrc.includes('<TabList'), 'TuiMirror.tsx must use TabList');
  assert.ok(mcpSrc.includes('<TabList'), 'McpConsoleView.tsx must use TabList');

  // 3 toggle controls
  assert.ok(appSrc.includes('<ToggleButton'), 'App.tsx TUI toggle must use ToggleButton');
  assert.ok(diffSrc.includes('<ToggleButton'), 'DiffViewer.tsx Split/Unified toggle must use ToggleButton');
  assert.ok(mcpSrc.includes('<ToggleButton'), 'McpConsoleView.tsx agent toggles must use ToggleButton');
});
