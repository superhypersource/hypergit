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

  it('prints package.json version and exits 0 on --version and -v', () => {
    const pkgPath = resolve(currentDir, '..', '..', 'package.json');
    const pkg = JSON.parse(
      execFileSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(pkgPath)}, 'utf8'))`], {
        encoding: 'utf8',
      })
    ) as { version: string };

    for (const flag of ['--version', '-v']) {
      const res = runCli([flag]);
      assert.equal(res.status, 0, `expected exit 0 for ${flag}, stderr=${res.stderr}`);
      assert.equal(res.stdout.trim(), `hypergit v${pkg.version}`);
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
      rmSync(repoDir, { recursive: true, force: true });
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
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
