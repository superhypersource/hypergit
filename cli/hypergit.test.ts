import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(currentDir, 'hypergit.js');

function runCli(args: string[], env?: Record<string, string>) {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? ''
  };
}

function git(cwd: string, args: string[]) {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Dev',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Dev',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  });
}

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hypergit-cli-test-'));
  git(dir, ['init', '-b', 'main']);
  return dir;
}

describe('hypergit CLI safety gates and diff loading', () => {
  it('exits with code 1 when secret-check --demo --json detects critical secrets', () => {
    const res = runCli(['secret-check', '--demo', '--json']);
    assert.equal(res.status, 1, `expected exit code 1, got ${res.status}; stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as {
      data: { passed: boolean; criticalCount: number; findings: Array<{ redactedPreview: string }> };
    };
    assert.equal(parsed.data.passed, false);
    assert.ok(parsed.data.criticalCount >= 1);
    for (const f of parsed.data.findings) {
      assert.ok(f.redactedPreview.includes('****'));
    }
  });

  it('secret-check --staged scans only staged changes and ignores unstaged files when HEAD is clean', () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(join(repoDir, 'clean.ts'), 'export const ok = true;\n');
      git(repoDir, ['add', 'clean.ts']);
      git(repoDir, ['commit', '-m', 'initial clean commit']);

      // Add an unstaged secret only -> --staged must pass with exit 0.
      const fakeToken = ['gho_', '9912AbCdEfGhIjKlMnOpQrSt'].join('');
      writeFileSync(join(repoDir, 'unstaged.ts'), `export const t = "${fakeToken}";\n`);

      const cleanStaged = runCli(['secret-check', '--repo', repoDir, '--staged', '--json']);
      assert.equal(cleanStaged.status, 0, `expected exit 0, stderr=${cleanStaged.stderr}`);
      const cleanParsed = JSON.parse(cleanStaged.stdout) as {
        data: { passed: boolean; scannedFiles: number; findings: unknown[] };
      };
      assert.equal(cleanParsed.data.passed, true);
      assert.equal(cleanParsed.data.scannedFiles, 0);
      assert.equal(cleanParsed.data.findings.length, 0);

      // Stage a different file containing a secret -> --staged must fail with exit 1 even though HEAD is clean.
      writeFileSync(join(repoDir, 'staged.ts'), `export const relay = "token:${fakeToken}";\n`);
      git(repoDir, ['add', 'staged.ts']);

      const blockedStaged = runCli(['secret-check', '--repo', repoDir, '--staged', '--json']);
      assert.equal(blockedStaged.status, 1);
      const blockedParsed = JSON.parse(blockedStaged.stdout) as {
        data: {
          passed: boolean;
          criticalCount: number;
          findings: Array<{ file: string; ruleId: string; redactedPreview: string }>;
        };
      };
      assert.equal(blockedParsed.data.passed, false);
      assert.equal(blockedParsed.data.criticalCount, 1);
      assert.equal(blockedParsed.data.findings[0].file, 'staged.ts');
      assert.equal(blockedParsed.data.findings[0].ruleId, 'HYP-SEC-001');
      assert.ok(blockedParsed.data.findings[0].redactedPreview.includes('****'));
      assert.ok(!blockedStaged.stdout.includes(fakeToken), 'raw token must never appear in stdout');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('pr-review --base <base> --head <head> evaluates multi-commit ranges, real license, and honest gates', () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(
        join(repoDir, 'LICENSE'),
        'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n'
      );
      writeFileSync(join(repoDir, 'index.ts'), 'export const v = 1;\n');
      git(repoDir, ['add', 'LICENSE', 'index.ts']);
      git(repoDir, ['commit', '-m', 'base commit']);

      git(repoDir, ['checkout', '-b', 'feat/multi-commit']);

      // Commit 1 on branch introduces a secret.
      const fakeAws = ['AKIA', 'IOSFODNN7REALKEY'].join('');
      writeFileSync(join(repoDir, 'auth.ts'), `export const key = "${fakeAws}";\n`);
      git(repoDir, ['add', 'auth.ts']);
      git(repoDir, ['commit', '-m', 'commit 1 with secret']);

      // Commit 2 on branch is completely clean (so HEAD alone would miss Commit 1!).
      writeFileSync(join(repoDir, 'docs.md'), '# Clean docs\n');
      git(repoDir, ['add', 'docs.md']);
      git(repoDir, ['commit', '-m', 'commit 2 clean docs']);

      const res = runCli(['pr-review', '--repo', repoDir, '--base', 'main', '--head', 'HEAD', '--json']);
      assert.equal(res.status, 1, `expected exit 1 on secret in earlier range commit, stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout) as {
        data: {
          baseRef: string;
          headRef: string;
          mergeable: boolean;
          filesChanged: number;
          gates: Array<{ id: string; status: string; detail: string; durationMs: number }>;
        };
      };

      assert.equal(parsed.data.baseRef, 'main');
      assert.equal(parsed.data.headRef, 'HEAD');
      assert.equal(parsed.data.mergeable, false);
      assert.equal(parsed.data.filesChanged, 2);

      const secretGate = parsed.data.gates.find((g) => g.id === 'gate-secret');
      const tsGate = parsed.data.gates.find((g) => g.id === 'gate-ts');
      const rustGate = parsed.data.gates.find((g) => g.id === 'gate-rust');
      const ossGate = parsed.data.gates.find((g) => g.id === 'gate-oss');

      assert.equal(secretGate?.status, 'fail');
      assert.equal(tsGate?.status, 'skip');
      assert.equal(tsGate?.durationMs, 0);
      assert.equal(rustGate?.status, 'skip');
      assert.equal(ossGate?.status, 'pass');
      assert.ok(ossGate?.detail.includes('MIT'), `expected MIT in detail, got: ${ossGate?.detail}`);
      assert.ok(ossGate?.detail.includes('LICENSE'));

      // Also verify inspect reports real MIT license (not hardcoded AGPL).
      const inspectRes = runCli(['inspect', '--repo', repoDir, '--json']);
      assert.equal(inspectRes.status, 0);
      const inspectParsed = JSON.parse(inspectRes.stdout) as { data: { license: string } };
      assert.equal(inspectParsed.data.license, 'MIT');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('scans diffs larger than 1 MiB accurately and fails closed when size limit is exceeded', () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(join(repoDir, 'seed.txt'), 'seed\n');
      git(repoDir, ['add', 'seed.txt']);
      git(repoDir, ['commit', '-m', 'seed']);

      // Build a >1.3 MiB staged file with a secret at the very end.
      const paddingLine = 'const filler = "0123456789abcdef0123456789abcdef0123456789abcdef";\n';
      const repeats = Math.ceil((1.3 * 1024 * 1024) / paddingLine.length);
      const fakeStripe = ['sk_live_', '9988776655AaBbCcDdEeFfGg'].join('');
      const hugeContent = paddingLine.repeat(repeats) + `const key = "${fakeStripe}";\n`;
      writeFileSync(join(repoDir, 'huge.ts'), hugeContent);
      git(repoDir, ['add', 'huge.ts']);

      // Default limit (64 MiB) must scan all >1.3 MiB lines and catch the secret at the end.
      const scanLarge = runCli(['secret-check', '--repo', repoDir, '--staged', '--json']);
      assert.equal(scanLarge.status, 1);
      const parsed = JSON.parse(scanLarge.stdout) as {
        data: { passed: boolean; criticalCount: number; scannedLines: number };
      };
      assert.equal(parsed.data.passed, false);
      assert.equal(parsed.data.criticalCount, 1);
      assert.ok(parsed.data.scannedLines > repeats);

      // Enforcing a smaller diff byte limit must fail closed with exit 1 and a clear size error.
      const failClosed = runCli(
        ['secret-check', '--repo', repoDir, '--staged', '--json'],
        { HYPERGIT_MAX_DIFF_BYTES: String(256 * 1024) }
      );
      assert.equal(failClosed.status, 1);
      assert.match(failClosed.stderr, /exceeded limit/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('supports stage, unstage, secret-gated commit, branch, dirty line stats, and real gate-ts/gate-rust in CLI', () => {
    const repoDir = createTempRepo();
    try {
      git(repoDir, ['config', 'user.name', 'Test Dev']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);

      writeFileSync(join(repoDir, 'mod.ts'), 'export const a = 1;\nexport const b = 2;\n');
      git(repoDir, ['add', 'mod.ts']);
      git(repoDir, ['commit', '-m', 'init']);

      // Modify file and check inspect reports non-zero additions and deletions
      writeFileSync(join(repoDir, 'mod.ts'), 'export const a = 10;\nexport const b = 2;\nexport const c = 3;\n');
      const inspectDirty = runCli(['inspect', '--repo', repoDir, '--json']);
      assert.equal(inspectDirty.status, 0);
      const dirtyParsed = JSON.parse(inspectDirty.stdout) as {
        data: { workingTree: Array<{ path: string; status: string; additions: number; deletions: number }> };
      };
      assert.equal(dirtyParsed.data.workingTree[0].path, 'mod.ts');
      assert.equal(dirtyParsed.data.workingTree[0].additions, 2);
      assert.equal(dirtyParsed.data.workingTree[0].deletions, 1);

      // Stage -> unstage -> stage -> commit via CLI
      const stageRes = runCli(['stage', 'mod.ts', '--repo', repoDir, '--json']);
      assert.equal(stageRes.status, 0, `stage failed: ${stageRes.stdout} ${stageRes.stderr}`);
      const unstageRes = runCli(['unstage', 'mod.ts', '--repo', repoDir, '--json']);
      assert.equal(unstageRes.status, 0, `unstage failed: ${unstageRes.stdout} ${unstageRes.stderr}`);
      const restageRes = runCli(['stage', 'mod.ts', '--repo', repoDir, '--json']);
      assert.equal(restageRes.status, 0);
      const commitRes = runCli(['commit', '-m', 'cli clean commit', '--repo', repoDir, '--json']);
      assert.equal(commitRes.status, 0, `commit failed: ${commitRes.stdout} ${commitRes.stderr}`);
      const commitParsed = JSON.parse(commitRes.stdout) as {
        data: { committed: boolean; sha: string };
      };
      assert.equal(commitParsed.data.committed, true);
      assert.ok(commitParsed.data.sha.length >= 7);

      // Stage secret and attempt CLI commit -> must exit 1 and not create commit
      const fakeAws = ['AKIA', 'IOSFODNN7CLITEST'].join('');
      writeFileSync(join(repoDir, 'creds.ts'), `export const k = "${fakeAws}";\n`);
      assert.equal(runCli(['stage', 'creds.ts', '--repo', repoDir, '--json']).status, 0);
      const blockedCommit = runCli(['commit', '-m', 'bad commit', '--repo', repoDir, '--json']);
      assert.equal(blockedCommit.status, 1);
      assert.ok(!blockedCommit.stdout.includes(fakeAws), 'raw secret must not appear in CLI output');
      const blockedParsed = JSON.parse(blockedCommit.stdout) as {
        data: { committed: boolean; secretReport: { passed: boolean } };
      };
      assert.equal(blockedParsed.data.committed, false);
      assert.equal(blockedParsed.data.secretReport.passed, false);
      assert.equal(runCli(['unstage', 'creds.ts', '--repo', repoDir, '--json']).status, 0);

      // Branch create & checkout via CLI
      const branchRes = runCli(['branch', '-b', 'feat/cli-branch', '--repo', repoDir, '--json']);
      assert.equal(branchRes.status, 0, `branch failed: ${branchRes.stdout} ${branchRes.stderr}`);
      const branchParsed = JSON.parse(branchRes.stdout) as {
        data: { ok: boolean; headBranch: string };
      };
      assert.equal(branchParsed.data.headBranch, 'feat/cli-branch');

      // Demo mode write must be rejected with exit code 1
      const demoWrite = runCli(['stage', 'mod.ts', '--demo', '--json']);
      assert.equal(demoWrite.status, 1);

      // Real gate-ts check in pr-review
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'cli-gate-test',
          license: 'MIT',
          scripts: { typecheck: 'node -e "process.exit(0)"' }
        })
      );
      git(repoDir, ['add', 'package.json']);
      git(repoDir, ['commit', '-m', 'add package.json']);

      const prRes = runCli(['pr-review', '--repo', repoDir, '--json']);
      assert.equal(prRes.status, 0, `pr-review failed: ${prRes.stdout} ${prRes.stderr}`);
      const prParsed = JSON.parse(prRes.stdout) as {
        data: { mergeable: boolean; gates: Array<{ id: string; status: string; durationMs: number }> };
      };
      assert.equal(prParsed.data.mergeable, true);
      const tsGate = prParsed.data.gates.find((g) => g.id === 'gate-ts');
      assert.equal(tsGate?.status, 'pass');
      assert.ok((tsGate?.durationMs ?? 0) > 0);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
