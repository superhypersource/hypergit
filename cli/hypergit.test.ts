import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridgeServer, isLoopbackOrigin } from './bridgeServer.js';
import { loadRepoSnapshot } from './gitLoader.js';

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
});

describe('hypergit working tree diffs, local bridge mutations, and CLI write commands', () => {
  function configureGitIdentity(repoDir: string) {
    git(repoDir, ['config', 'user.name', 'Test Dev']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
  }

  it('loads real non-zero additions/deletions and diffs for staged, unstaged, untracked, and partially staged files', async () => {
    const repoDir = createTempRepo();
    try {
      configureGitIdentity(repoDir);
      writeFileSync(join(repoDir, 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
      writeFileSync(join(repoDir, 'partial.ts'), 'line1\nline2\nline3\n');
      git(repoDir, ['add', 'app.ts', 'partial.ts']);
      git(repoDir, ['commit', '-m', 'init']);

      // Unstaged modification on app.ts
      writeFileSync(join(repoDir, 'app.ts'), 'export const a = 10;\nexport const b = 2;\nexport const c = 3;\n');

      // Partially staged file: stage one change, then add another unstaged edit
      writeFileSync(join(repoDir, 'partial.ts'), 'line1-staged\nline2\nline3\n');
      git(repoDir, ['add', 'partial.ts']);
      writeFileSync(join(repoDir, 'partial.ts'), 'line1-staged\nline2\nline3-unstaged\nline4-unstaged\n');

      // Untracked file
      writeFileSync(join(repoDir, 'notes.md'), '# Notes\nhello world\n');

      const snapshot = await loadRepoSnapshot({ repoPath: repoDir });
      assert.equal(snapshot.dirtyCount, 3);

      const appEntry = snapshot.workingTree.find((w) => w.path === 'app.ts');
      assert.ok(appEntry);
      assert.equal(appEntry.staged, false);
      assert.equal(appEntry.unstaged, true);
      assert.equal(appEntry.unstagedAdditions, 2);
      assert.equal(appEntry.unstagedDeletions, 1);

      const partialEntry = snapshot.workingTree.find((w) => w.path === 'partial.ts');
      assert.ok(partialEntry);
      assert.equal(partialEntry.staged, true);
      assert.equal(partialEntry.unstaged, true);
      assert.ok((partialEntry.stagedAdditions ?? 0) > 0);
      assert.ok((partialEntry.unstagedAdditions ?? 0) > 0);

      const untrackedEntry = snapshot.workingTree.find((w) => w.path === 'notes.md');
      assert.ok(untrackedEntry);
      assert.equal(untrackedEntry.status, 'untracked');
      assert.equal(untrackedEntry.unstaged, true);
      assert.equal(untrackedEntry.unstagedAdditions, 2);
      assert.equal(untrackedEntry.unstagedDeletions, 0);

      assert.ok(snapshot.stagedFiles?.some((f) => f.path === 'partial.ts' && f.hunks.length > 0));
      assert.ok(snapshot.unstagedFiles?.some((f) => f.path === 'app.ts' && f.hunks.length > 0));
      assert.ok(snapshot.unstagedFiles?.some((f) => f.path === 'partial.ts' && f.hunks.length > 0));
      assert.ok(snapshot.unstagedFiles?.some((f) => f.path === 'notes.md' && f.additions === 2));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('validates loopback origins strictly and rejects missing token or non-loopback Origin with HTTP 403', async () => {
    assert.equal(isLoopbackOrigin('http://localhost:5173'), true);
    assert.equal(isLoopbackOrigin('http://127.0.0.1:7420'), true);
    assert.equal(isLoopbackOrigin('http://[::1]:5173'), true);
    assert.equal(isLoopbackOrigin('https://evil.example'), false);
    assert.equal(isLoopbackOrigin('http://127.0.0.1.evil.example'), false);
    assert.equal(isLoopbackOrigin('http://localhost.evil.example'), false);

    const repoDir = createTempRepo();
    const bridge = createBridgeServer({ repoPath: repoDir, port: 0, token: 'secret-bridge-token' });
    try {
      configureGitIdentity(repoDir);
      writeFileSync(join(repoDir, 'file.txt'), 'v1\n');
      git(repoDir, ['add', 'file.txt']);
      git(repoDir, ['commit', '-m', 'init']);
      writeFileSync(join(repoDir, 'file.txt'), 'v2\n');

      await new Promise<void>((resolveListen) => {
        bridge.server.listen(0, '127.0.0.1', () => resolveListen());
      });
      const addr = bridge.server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Missing token -> 403 and no Git mutation
      const noTokenRes = await fetch(`${baseUrl}/api/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
        body: JSON.stringify({ paths: ['file.txt'] })
      });
      assert.equal(noTokenRes.status, 403);

      // Non-loopback Origin even with valid token -> 403 and no Git mutation
      const badOriginRes = await fetch(`${baseUrl}/api/stage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'X-Hypergit-Token': bridge.token
        },
        body: JSON.stringify({ paths: ['file.txt'] })
      });
      assert.equal(badOriginRes.status, 403);

      // Confirm file.txt was NOT staged by rejected requests
      const statusAfterRejected = execFileSync('git', ['status', '--porcelain'], {
        cwd: repoDir,
        encoding: 'utf8'
      }).trim();
      assert.equal(statusAfterRejected, 'M file.txt');
    } finally {
      await bridge.close();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('executes stage, unstage, discard, commit, and amend through the bridge and invalidates snapshot cache', async () => {
    const repoDir = createTempRepo();
    const bridge = createBridgeServer({ repoPath: repoDir, port: 0 });
    try {
      configureGitIdentity(repoDir);
      writeFileSync(join(repoDir, 'a.ts'), 'export const a = 1;\n');
      writeFileSync(join(repoDir, 'b.ts'), 'export const b = 1;\n');
      git(repoDir, ['add', 'a.ts', 'b.ts']);
      git(repoDir, ['commit', '-m', 'initial']);

      writeFileSync(join(repoDir, 'a.ts'), 'export const a = 2;\n');
      writeFileSync(join(repoDir, 'b.ts'), 'export const b = 2;\n');
      writeFileSync(join(repoDir, 'scratch.tmp'), 'temporary\n');

      await new Promise<void>((resolveListen) => {
        bridge.server.listen(0, '127.0.0.1', () => resolveListen());
      });
      const addr = bridge.server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // GET /api/snapshot returns token header and initial dirtyCount=3 (and warms cache)
      const snapRes = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Origin: 'http://localhost:5173' }
      });
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      const token = snapRes.headers.get('x-hypergit-token');
      assert.equal(token, bridge.token);
      const initialSnap = (await snapRes.json()) as { dirtyCount: number; headSha: string };
      assert.equal(initialSnap.dirtyCount, 3);

      const post = async (path: string, body: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://localhost:5173',
            'X-Hypergit-Token': token!
          },
          body: JSON.stringify(body)
        });
        assert.equal(res.status, 200, `${path} failed with ${res.status}`);
        return (await res.json()) as {
          ok: boolean;
          sha?: string;
          snapshot: {
            dirtyCount: number;
            headSha: string;
            workingTree: Array<{ path: string; staged?: boolean; unstaged?: boolean }>;
            commits: Array<{ sha: string; subject: string }>;
          };
        };
      };

      // Stage a.ts
      const afterStage = await post('/api/stage', { paths: ['a.ts'] });
      assert.equal(afterStage.snapshot.workingTree.find((w) => w.path === 'a.ts')?.staged, true);

      // Unstage a.ts
      const afterUnstage = await post('/api/unstage', { paths: ['a.ts'] });
      assert.equal(afterUnstage.snapshot.workingTree.find((w) => w.path === 'a.ts')?.staged, false);

      // Discard tracked b.ts and untracked scratch.tmp
      const afterDiscardTracked = await post('/api/discard', { path: 'b.ts' });
      assert.equal(readFileSync(join(repoDir, 'b.ts'), 'utf8'), 'export const b = 1;\n');
      assert.equal(afterDiscardTracked.snapshot.dirtyCount, 2);

      const afterDiscardUntracked = await post('/api/discard', { path: 'scratch.tmp' });
      assert.equal(existsSync(join(repoDir, 'scratch.tmp')), false);
      assert.equal(afterDiscardUntracked.snapshot.dirtyCount, 1);

      // Stage all and commit
      await post('/api/stage', { all: true });
      const afterCommit = await post('/api/commit', {
        subject: 'feat: update a.ts',
        body: 'Updated via local bridge'
      });
      assert.equal(afterCommit.snapshot.dirtyCount, 0);
      assert.notEqual(afterCommit.snapshot.headSha, initialSnap.headSha);
      assert.equal(afterCommit.snapshot.commits[0].subject, 'feat: update a.ts');

      // Amend commit subject
      const afterAmend = await post('/api/commit', {
        subject: 'feat: update a.ts (amended)',
        amend: true
      });
      assert.equal(afterAmend.snapshot.commits[0].subject, 'feat: update a.ts (amended)');
    } finally {
      await bridge.close();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('supports CLI stage, unstage, and commit subcommands', () => {
    const repoDir = createTempRepo();
    try {
      configureGitIdentity(repoDir);
      writeFileSync(join(repoDir, 'seed.ts'), 'export const v = 1;\n');
      git(repoDir, ['add', 'seed.ts']);
      git(repoDir, ['commit', '-m', 'seed']);

      writeFileSync(join(repoDir, 'seed.ts'), 'export const v = 2;\n');

      const stageRes = runCli(['stage', 'seed.ts', '--repo', repoDir, '--json']);
      assert.equal(stageRes.status, 0, stageRes.stderr);
      const stagedParsed = JSON.parse(stageRes.stdout) as { ok: boolean; workingTree: Array<{ staged: boolean }> };
      assert.equal(stagedParsed.ok, true);
      assert.equal(stagedParsed.workingTree[0].staged, true);

      const unstageRes = runCli(['unstage', 'seed.ts', '--repo', repoDir, '--json']);
      assert.equal(unstageRes.status, 0, unstageRes.stderr);
      const unstagedParsed = JSON.parse(unstageRes.stdout) as { ok: boolean; workingTree: Array<{ staged: boolean }> };
      assert.equal(unstagedParsed.workingTree[0].staged, false);

      const stageAllRes = runCli(['stage', '--all', '--repo', repoDir, '--json']);
      assert.equal(stageAllRes.status, 0, stageAllRes.stderr);

      const commitRes = runCli(['commit', '-m', 'feat: cli commit', '--repo', repoDir, '--json']);
      assert.equal(commitRes.status, 0, commitRes.stderr);
      const commitParsed = JSON.parse(commitRes.stdout) as { ok: boolean; subject: string; dirtyCount: number };
      assert.equal(commitParsed.ok, true);
      assert.equal(commitParsed.subject, 'feat: cli commit');
      assert.equal(commitParsed.dirtyCount, 0);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
