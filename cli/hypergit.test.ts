import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeSecretRisk, evaluatePrReview, executeHyperAction } from '../src/core/engine.js';
import { loadRepoSnapshot } from './gitLoader.js';
import { startBridgeServer } from './hypergit.js';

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

  it('loadRepoSnapshot populates checkResults when verify=true and evaluatePrReview reports real pass/fail and durations', async () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(
        join(repoDir, 'LICENSE'),
        'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n'
      );
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'verify-pass-fixture',
          scripts: { typecheck: 'node -e "process.exit(0)"' }
        })
      );
      writeFileSync(join(repoDir, 'app.ts'), 'export const ok = true;\n');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'passing typecheck fixture']);

      const passSnap = await loadRepoSnapshot({ repoPath: repoDir, verify: true });
      assert.ok(passSnap.checkResults, 'expected checkResults to be populated');
      assert.equal(passSnap.checkResults['gate-ts']?.status, 'pass');
      assert.ok((passSnap.checkResults['gate-ts']?.durationMs ?? 0) > 0);
      assert.equal(passSnap.checkResults['gate-rust']?.status, 'skip');
      assert.equal(passSnap.checkResults['gate-rust']?.skipReason, 'unavailable');

      const passReport = evaluatePrReview(
        passSnap,
        passSnap.commits[0],
        analyzeSecretRisk(passSnap.commits[0].files)
      );
      assert.equal(passReport.mergeable, true);
      const tsPassGate = passReport.gates.find((g) => g.id === 'gate-ts');
      const rustSkipGate = passReport.gates.find((g) => g.id === 'gate-rust');
      assert.equal(tsPassGate?.status, 'pass');
      assert.equal(tsPassGate?.verified, true);
      assert.ok((tsPassGate?.durationMs ?? 0) > 0);
      assert.equal(rustSkipGate?.status, 'skip');
      assert.equal(rustSkipGate?.skipReason, 'unavailable');

      const actionResult = executeHyperAction(passSnap, 'pr_review');
      assert.ok(actionResult.trace, 'expected ExecutionTrace on HyperActionResult');
      assert.ok(actionResult.trace.spans.some((s) => s.name === 'snapshot.resolve'));
      assert.ok(actionResult.trace.spans.some((s) => s.name === 'secret.scan'));
      assert.ok(actionResult.trace.spans.some((s) => s.name === 'pr.gates'));

      // Now make typecheck fail -> evaluatePrReview must report fail and mergeable=false.
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'verify-fail-fixture',
          scripts: { typecheck: 'node -e "console.error(\'TS2322: type mismatch\'); process.exit(1)"' }
        })
      );
      const failSnap = await loadRepoSnapshot({ repoPath: repoDir, verify: true });
      assert.equal(failSnap.checkResults?.['gate-ts']?.status, 'fail');
      assert.ok((failSnap.checkResults?.['gate-ts']?.durationMs ?? 0) > 0);
      assert.match(failSnap.checkResults?.['gate-ts']?.detail ?? '', /TS2322/);

      const failReport = evaluatePrReview(
        failSnap,
        failSnap.commits[0],
        analyzeSecretRisk(failSnap.commits[0].files)
      );
      assert.equal(failReport.mergeable, false);
      assert.equal(failReport.gates.find((g) => g.id === 'gate-ts')?.status, 'fail');

      // Now make typecheck stall -> verifyTimeoutMs must abort cleanly with fail status.
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'verify-timeout-fixture',
          scripts: { typecheck: 'node -e "setTimeout(() => {}, 5000)"' }
        })
      );
      const timeoutSnap = await loadRepoSnapshot({
        repoPath: repoDir,
        verify: true,
        verifyTimeoutMs: 120
      });
      assert.equal(timeoutSnap.checkResults?.['gate-ts']?.status, 'fail');
      assert.match(timeoutSnap.checkResults?.['gate-ts']?.detail ?? '', /timed out/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('bridge server binds to 127.0.0.1 and serves /api/health, /api/action, and redacted /api/agent/review', async () => {
    const server = startBridgeServer({ demo: true, port: 0, silent: true });
    try {
      await new Promise<void>((resolveReady) => {
        if (server.listening) resolveReady();
        else server.once('listening', () => resolveReady());
      });
      const address = server.address() as AddressInfo;
      assert.equal(address.address, '127.0.0.1');
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; host: string };
      assert.equal(health.ok, true);
      assert.equal(health.host, '127.0.0.1');

      const actionRes = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pr_review', params: {} })
      });
      assert.equal(actionRes.status, 200);
      const actionData = (await actionRes.json()) as {
        action: string;
        trace?: { traceId: string; spans: Array<{ name: string }> };
      };
      assert.equal(actionData.action, 'pr_review');
      assert.ok(actionData.trace?.traceId);
      assert.ok(actionData.trace?.spans.some((s) => s.name === 'pr.gates'));

      const rawSecret = ['ghp_', 'BridgeTestSecretToken12345678'].join('');
      const reviewRes = await fetch(`${baseUrl}/api/agent/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          directive: `Audit token leak ${rawSecret} in mcp/server.ts`,
          file: 'mcp/server.ts',
          maxIterations: 5
        })
      });
      assert.equal(reviewRes.status, 200);
      const reviewText = await reviewRes.text();
      assert.ok(!reviewText.includes(rawSecret), 'raw secret must never be returned by bridge');

      const reviewData = JSON.parse(reviewText) as {
        comments: Array<{ role: string; traceId?: string }>;
        redactedCount: number;
        trace: { iteration: number; maxIterations: number };
      };
      assert.ok(reviewData.redactedCount >= 1);
      assert.equal(reviewData.trace.maxIterations, 3, 'maxIterations must be capped at 3');
      assert.ok(reviewData.comments.length >= 1 && reviewData.comments.length <= 3);
      assert.ok(reviewData.comments.every((c) => c.role === 'agent' && Boolean(c.traceId)));
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
