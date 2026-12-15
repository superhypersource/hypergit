import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

test('hypergit form-a11y static audit passes with 0 unlabeled controls or unwired alerts', () => {
  const output = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-form-a11y.mjs')], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.match(output, /\[check-form-a11y\] OK/);
  assert.match(output, /0 violations/);
});

test('hypergit form primitives and remediated views wire labels, aria-invalid, aria-describedby, and --hg-* tokens', () => {
  const formPrimitives = fs.readFileSync(
    path.join(ROOT, 'src', 'components', 'form-a11y', 'index.tsx'),
    'utf8'
  );
  assert.ok(formPrimitives.includes('role="alert"'));
  assert.ok(formPrimitives.includes('aria-invalid'));
  assert.ok(formPrimitives.includes('aria-describedby'));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(formPrimitives), 'form primitives must not contain hardcoded hex colors');

  const connectModal = fs.readFileSync(
    path.join(ROOT, 'src', 'components', 'ConnectGitModal.tsx'),
    'utf8'
  );
  assert.ok(connectModal.includes('htmlFor="hg-github-target"'));
  assert.ok(connectModal.includes('id="hg-connect-error"'));
  assert.ok(connectModal.includes("aria-describedby={error && tab === 'github' ? 'hg-connect-error' : undefined}"));

  const tuiMirror = fs.readFileSync(path.join(ROOT, 'src', 'components', 'TuiMirror.tsx'), 'utf8');
  assert.ok(tuiMirror.includes('id="hg-tui-prompt"'));
  assert.ok(tuiMirror.includes('id="hg-tui-prompt-error"'));
  assert.ok(tuiMirror.includes("aria-describedby={promptError ? 'hg-tui-prompt-error' : undefined}"));
});
