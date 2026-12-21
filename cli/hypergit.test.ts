import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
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
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

interface RunningBridge {
  child: ChildProcess;
  port: number;
  token: string;
  stop: () => Promise<void>;
}

async function startBridgeProcess(args: string[]): Promise<RunningBridge> {
  const child = spawn(process.execPath, [cliEntry, 'bridge', '--port', '0', ...args], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';

  const started = await new Promise<{ port: number; token: string }>((resolveStart, rejectStart) => {
    const timeout = setTimeout(() => {
      rejectStart(new Error(`Timed out waiting for bridge startup. stdout=${stdout} stderr=${stderr}`));
    }, 10_000);

    const checkReady = () => {
      const portMatch = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      const tokenMatch = /Bridge token: ([0-9a-f]{64})/.exec(stdout);
      if (portMatch && tokenMatch) {
        clearTimeout(timeout);
        resolveStart({ port: Number(portMatch[1]), token: tokenMatch[1] });
      }
    };

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      checkReady();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      rejectStart(new Error(`Bridge exited early with code ${code}. stdout=${stdout} stderr=${stderr}`));
    });
  });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
          resolveExit();
        }, 3000);
      });
    }
  };

  return { child, port: started.port, token: started.token, stop };
}

describe('hypergit bridge CORS allowlist and bearer token authentication', () => {
  it('blocks untrusted origins with 403, enforces bearer token with 401, and allows trusted origin + valid token', async () => {
    const repoDir = createTempRepo();
    let bridge: RunningBridge | undefined;
    try {
      const marker = 'BRIDGE_MARKER_DIFF_VALUE';
      writeFileSync(join(repoDir, 'marker.ts'), `export const marker = "${marker}";\n`);
      git(repoDir, ['add', 'marker.ts']);
      git(repoDir, ['commit', '-m', 'add marker commit']);

      bridge = await startBridgeProcess(['--repo', repoDir]);
      const baseUrl = `http://127.0.0.1:${bridge.port}`;

      // 1. Untrusted Origin on GET /api/snapshot -> 403, no ACAO, Vary: Origin, no marker leak
      const untrustedGet = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: { Origin: 'https://untrusted.example' }
      });
      assert.equal(untrustedGet.status, 403);
      const untrustedAcao = untrustedGet.headers.get('access-control-allow-origin') ?? '';
      assert.equal(untrustedAcao, '');
      assert.equal(untrustedGet.headers.get('vary'), 'Origin');
      const untrustedBody = await untrustedGet.text();
      assert.ok(!untrustedBody.includes(marker));

      // 2. Untrusted Origin even with valid bearer token -> still 403
      const untrustedWithToken = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: {
          Origin: 'https://untrusted.example',
          Authorization: `Bearer ${bridge.token}`
        }
      });
      assert.equal(untrustedWithToken.status, 403);
      assert.equal(untrustedWithToken.headers.get('access-control-allow-origin'), null);

      // 3. Untrusted Origin on OPTIONS preflight -> 403, no ACAO
      const untrustedOptions = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://untrusted.example' }
      });
      assert.equal(untrustedOptions.status, 403);
      assert.equal(untrustedOptions.headers.get('access-control-allow-origin'), null);

      // 4. Allowed Origin on OPTIONS preflight -> 204, echoed origin, Authorization allowed
      const allowedOptions = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173' }
      });
      assert.equal(allowedOptions.status, 204);
      assert.equal(allowedOptions.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      assert.equal(allowedOptions.headers.get('vary'), 'Origin');
      assert.match(allowedOptions.headers.get('access-control-allow-headers') ?? '', /Authorization/i);

      // 5. Allowed Origin without bearer token -> 401 on GET /api/snapshot and POST /api/action
      const missingTokenGet = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: { Origin: 'http://localhost:5173' }
      });
      assert.equal(missingTokenGet.status, 401);
      assert.equal(missingTokenGet.headers.get('www-authenticate'), 'Bearer');
      assert.ok(!(await missingTokenGet.text()).includes(marker));

      const missingTokenPost = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ action: 'inspect_repo', params: {} })
      });
      assert.equal(missingTokenPost.status, 401);

      // 6. Wrong bearer token -> 401
      const wrongTokenGet = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: {
          Origin: 'http://localhost:5173',
          Authorization: 'Bearer wrong-token-value'
        }
      });
      assert.equal(wrongTokenGet.status, 401);

      // 7. Non-browser client without Origin header still requires bearer token
      const noOriginNoToken = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(noOriginNoToken.status, 401);

      const noOriginWithToken = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${bridge.token}` }
      });
      assert.equal(noOriginWithToken.status, 200);
      assert.equal(noOriginWithToken.headers.get('access-control-allow-origin'), null);

      // 8. Allowed Origin + valid bearer token -> 200 on GET /api/snapshot and POST /api/action
      const validGet = await fetch(`${baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: {
          Origin: 'http://localhost:5173',
          Authorization: `Bearer ${bridge.token}`
        }
      });
      assert.equal(validGet.status, 200);
      assert.equal(validGet.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      assert.equal(validGet.headers.get('vary'), 'Origin');
      const snapshotJson = (await validGet.json()) as { commits: Array<{ subject: string }> };
      assert.equal(snapshotJson.commits[0].subject, 'add marker commit');

      const validPost = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:5173',
          Authorization: `Bearer ${bridge.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ action: 'inspect_repo', params: {} })
      });
      assert.equal(validPost.status, 200);
      assert.equal(validPost.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    } finally {
      await bridge?.stop();
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('supports --allow-origin for custom workbench origins and rejects wildcard --allow-origin *', async () => {
    const repoDir = createTempRepo();
    let bridge: RunningBridge | undefined;
    try {
      writeFileSync(join(repoDir, 'README.md'), '# hello\n');
      git(repoDir, ['add', 'README.md']);
      git(repoDir, ['commit', '-m', 'init']);

      // Wildcard --allow-origin must be rejected immediately
      const wildcardRes = runCli(['bridge', '--repo', repoDir, '--port', '0', '--allow-origin', '*']);
      assert.equal(wildcardRes.status, 1);
      assert.match(wildcardRes.stderr, /wildcard/i);

      // Custom origin is explicitly allowed while untrusted origins remain blocked
      bridge = await startBridgeProcess([
        '--repo',
        repoDir,
        '--allow-origin',
        'http://localhost:8080'
      ]);
      const baseUrl = `http://127.0.0.1:${bridge.port}`;

      const customAllowed = await fetch(`${baseUrl}/api/snapshot`, {
        headers: {
          Origin: 'http://localhost:8080',
          Authorization: `Bearer ${bridge.token}`
        }
      });
      assert.equal(customAllowed.status, 200);
      assert.equal(customAllowed.headers.get('access-control-allow-origin'), 'http://localhost:8080');

      const stillBlocked = await fetch(`${baseUrl}/api/snapshot`, {
        headers: {
          Origin: 'https://untrusted.example',
          Authorization: `Bearer ${bridge.token}`
        }
      });
      assert.equal(stillBlocked.status, 403);
      assert.equal(stillBlocked.headers.get('access-control-allow-origin'), null);
    } finally {
      await bridge?.stop();
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('executes fetch, pull (--ff-only), push (--set-upstream), rejects force-push/demo/invalid names, and syncs via bridge', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hypergit-remote-sync-'));
    const bareDir = join(baseDir, 'remote.git');
    const repoA = join(baseDir, 'repo-a');
    const repoB = join(baseDir, 'repo-b');
    let bridge: RunningBridge | undefined;

    try {
      git(baseDir, ['init', '--bare', bareDir]);
      git(baseDir, ['clone', bareDir, repoA]);
      git(repoA, ['checkout', '-b', 'main']);
      writeFileSync(join(repoA, 'README.md'), '# sync\n');
      git(repoA, ['add', 'README.md']);
      git(repoA, ['commit', '-m', 'initial commit']);

      // Demo mode must reject remote sync
      const demoPush = runCli(['push', '--demo', '--json']);
      assert.equal(demoPush.status, 1);
      const demoParsed = JSON.parse(demoPush.stdout) as { data: { ok: boolean; error: string } };
      assert.equal(demoParsed.data.ok, false);
      assert.match(demoParsed.data.error, /demo mode/i);

      // Force-push flags must be rejected
      const forcePush = runCli(['push', '--repo', repoA, '--force', '--json']);
      assert.equal(forcePush.status, 1);
      const forceParsed = JSON.parse(forcePush.stdout) as { data: { ok: boolean; error: string } };
      assert.equal(forceParsed.data.ok, false);
      assert.match(forceParsed.data.error, /force-push/i);

      const leasePush = runCli(['push', '--repo', repoA, '--force-with-lease', '--json']);
      assert.equal(leasePush.status, 1);

      // Invalid remote name (leading hyphen) must be rejected
      const badRemote = runCli(['fetch', '--repo', repoA, '--remote', '--evil', '--json']);
      assert.equal(badRemote.status, 1);
      const badRemoteParsed = JSON.parse(badRemote.stdout) as { data: { ok: boolean; error: string } };
      assert.equal(badRemoteParsed.data.ok, false);
      assert.match(badRemoteParsed.data.error, /remote name/i);

      // Publish unpublished main branch with --set-upstream
      const publishRes = runCli(['push', '--repo', repoA, '--set-upstream', '--json']);
      assert.equal(publishRes.status, 0, `publish failed: ${publishRes.stdout} ${publishRes.stderr}`);
      const publishParsed = JSON.parse(publishRes.stdout) as {
        data: { ok: boolean; upstream?: string; ahead?: number; behind?: number };
      };
      assert.equal(publishParsed.data.ok, true);
      assert.equal(publishParsed.data.upstream, 'origin/main');
      assert.equal(publishParsed.data.ahead, 0);
      assert.equal(publishParsed.data.behind, 0);

      // Clone repoB, commit and push a new commit to origin/main
      git(baseDir, ['clone', bareDir, repoB]);
      git(repoB, ['checkout', 'main']);
      writeFileSync(join(repoB, 'remote.txt'), 'from remote\n');
      git(repoB, ['add', 'remote.txt']);
      git(repoB, ['commit', '-m', 'remote update']);
      git(repoB, ['push', 'origin', 'main']);

      // Fetch in repoA -> behind becomes 1
      const fetchRes = runCli(['fetch', '--repo', repoA, '--json']);
      assert.equal(fetchRes.status, 0, `fetch failed: ${fetchRes.stdout}`);
      const fetchParsed = JSON.parse(fetchRes.stdout) as {
        data: { ok: boolean; ahead?: number; behind?: number };
      };
      assert.equal(fetchParsed.data.ok, true);
      assert.equal(fetchParsed.data.ahead, 0);
      assert.equal(fetchParsed.data.behind, 1);

      // Pull in repoA -> fast-forwards, behind becomes 0
      const pullRes = runCli(['pull', '--repo', repoA, '--json']);
      assert.equal(pullRes.status, 0, `pull failed: ${pullRes.stdout}`);
      const pullParsed = JSON.parse(pullRes.stdout) as {
        data: { ok: boolean; ahead?: number; behind?: number };
      };
      assert.equal(pullParsed.data.ok, true);
      assert.equal(pullParsed.data.behind, 0);

      // Diverge repoA and repoB -> pull must refuse non-ff by default
      writeFileSync(join(repoB, 'diverge-b.txt'), 'b\n');
      git(repoB, ['add', 'diverge-b.txt']);
      git(repoB, ['commit', '-m', 'diverge B']);
      git(repoB, ['push', 'origin', 'main']);

      writeFileSync(join(repoA, 'diverge-a.txt'), 'a\n');
      git(repoA, ['add', 'diverge-a.txt']);
      git(repoA, ['commit', '-m', 'diverge A']);

      const divergedPull = runCli(['pull', '--repo', repoA, '--json']);
      assert.equal(divergedPull.status, 1);
      const divergedParsed = JSON.parse(divergedPull.stdout) as {
        data: { ok: boolean; error: string };
      };
      assert.equal(divergedParsed.data.ok, false);
      assert.match(divergedParsed.data.error, /fast-forward|--ff-only|diverged/i);

      // Test bridge POST /api/action remote sync + snapshot cache invalidation on a fresh branch
      git(repoA, ['checkout', '-b', 'feat/bridge-sync']);
      writeFileSync(join(repoA, 'bridge.txt'), 'bridge sync\n');
      git(repoA, ['add', 'bridge.txt']);
      git(repoA, ['commit', '-m', 'bridge branch commit']);

      bridge = await startBridgeProcess(['--repo', repoA]);
      const baseUrl = `http://127.0.0.1:${bridge.port}`;
      const headers = {
        Origin: 'http://localhost:5173',
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json'
      };

      const beforeSnap = (await (await fetch(`${baseUrl}/api/snapshot`, { headers })).json()) as {
        branches: Array<{ name: string; upstream?: string; ahead?: number }>;
      };
      const beforeBranch = beforeSnap.branches.find((b) => b.name === 'feat/bridge-sync');
      assert.equal(beforeBranch?.upstream, undefined);

      const bridgePushRes = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'push', params: { setUpstream: true } })
      });
      assert.equal(bridgePushRes.status, 200);
      const bridgePushJson = (await bridgePushRes.json()) as {
        data: { ok: boolean; upstream?: string; ahead?: number };
      };
      assert.equal(bridgePushJson.data.ok, true);
      assert.equal(bridgePushJson.data.upstream, 'origin/feat/bridge-sync');
      assert.equal(bridgePushJson.data.ahead, 0);

      // Subsequent /api/snapshot must reflect invalidated cache with upstream set
      const afterSnap = (await (await fetch(`${baseUrl}/api/snapshot`, { headers })).json()) as {
        branches: Array<{ name: string; upstream?: string; ahead?: number }>;
      };
      const afterBranch = afterSnap.branches.find((b) => b.name === 'feat/bridge-sync');
      assert.equal(afterBranch?.upstream, 'origin/feat/bridge-sync');
      assert.equal(afterBranch?.ahead, 0);
    } finally {
      await bridge?.stop();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
