import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { DiffLoadError, GitLoadError, loadRepoSnapshot, runGit, runGitStreaming } from './gitLoader.js';
import { createBridgeServer } from './hypergit.js';

const TEST_BRIDGE_TOKEN = 'test-bridge-token';

function git(cwd: string, args: string[]): void {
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

async function withBridgeServer(
  options: { repoPath?: string; demo?: boolean; cacheTtlMs?: number },
  fn: (baseUrl: string, authHeaders: Record<string, string>) => Promise<void>
): Promise<void> {
  const server = createBridgeServer({ ...options, bridgeToken: TEST_BRIDGE_TOKEN });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` };
  try {
    await fn(baseUrl, authHeaders);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('hypergit gitLoader timeout and SIGKILL escalation', () => {
  it('sets GIT_TERMINAL_PROMPT=0 in runGit and runGitStreaming', async () => {
    const out1 = await runGit(
      process.cwd(),
      ['-e', "process.stdout.write(process.env.GIT_TERMINAL_PROMPT || '')"],
      { gitBin: process.execPath, timeoutMs: 2000 }
    );
    assert.equal(out1, '0');

    const out2 = await runGitStreaming(
      process.cwd(),
      ['-e', "process.stdout.write(process.env.GIT_TERMINAL_PROMPT || '')"],
      1024,
      { gitBin: process.execPath, timeoutMs: 2000 }
    );
    assert.equal(out2, '0');
  });

  it('terminates hung runGit child via SIGTERM -> SIGKILL within timeout + grace window', async () => {
    const started = Date.now();
    await assert.rejects(
      () =>
        runGit(
          process.cwd(),
          ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
          { gitBin: process.execPath, timeoutMs: 100, killGraceMs: 100 }
        ),
      (err: NodeJS.ErrnoException & { killed?: boolean }) => {
        assert.equal(err.code, 'ETIMEDOUT');
        assert.equal(err.killed, true);
        assert.match(err.message, /timed out/i);
        return true;
      }
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `Expected hung runGit to terminate quickly, took ${elapsed}ms`);
  });

  it('terminates hung runGitStreaming child on timeout and on maxBytes overflow with SIGKILL fallback', async () => {
    const started = Date.now();
    await assert.rejects(
      () =>
        runGitStreaming(
          process.cwd(),
          ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
          1024,
          { gitBin: process.execPath, timeoutMs: 100, killGraceMs: 100 }
        ),
      (err: DiffLoadError & { code?: string; killed?: boolean }) => {
        assert.ok(err instanceof DiffLoadError);
        assert.equal(err.code, 'ETIMEDOUT');
        assert.equal(err.killed, true);
        return true;
      }
    );
    assert.ok(Date.now() - started < 2000);

    await assert.rejects(
      () =>
        runGitStreaming(
          process.cwd(),
          [
            '-e',
            "process.on('SIGTERM', () => {}); process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000);"
          ],
          512,
          { gitBin: process.execPath, timeoutMs: 5000, killGraceMs: 100 }
        ),
      (err: DiffLoadError) => {
        assert.ok(err instanceof DiffLoadError);
        assert.match(err.message, /exceeded limit/i);
        return true;
      }
    );
  });
});

describe('cli/gitLoader typed errors and bridge HTTP responses', () => {
  it('throws GitLoadError(INVALID_REPO_PATH) for non-existent paths instead of returning demo data', async () => {
    const missingPath = join(tmpdir(), `hypergit-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await assert.rejects(
      () => loadRepoSnapshot({ repoPath: missingPath }),
      (err: unknown) => {
        assert.ok(err instanceof GitLoadError);
        assert.equal(err.code, 'INVALID_REPO_PATH');
        assert.equal(err.httpStatus, 400);
        assert.match(err.message, /does not exist|not a directory/i);
        return true;
      }
    );
  });

  it('throws GitLoadError(NOT_A_GIT_REPO) for non-Git directories both with and without repoPath', async () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), 'hypergit-nongit-'));
    const originalCwd = process.cwd();
    try {
      await assert.rejects(
        () => loadRepoSnapshot({ repoPath: nonGitDir }),
        (err: unknown) => {
          assert.ok(err instanceof GitLoadError);
          assert.equal(err.code, 'NOT_A_GIT_REPO');
          assert.equal(err.httpStatus, 400);
          return true;
        }
      );

      process.chdir(nonGitDir);
      await assert.rejects(
        () => loadRepoSnapshot({}),
        (err: unknown) => {
          assert.ok(err instanceof GitLoadError);
          assert.equal(err.code, 'NOT_A_GIT_REPO');
          return true;
        }
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('throws GitLoadError(UNBORN_HEAD) for an empty repository with no commits', async () => {
    const emptyRepo = mkdtempSync(join(tmpdir(), 'hypergit-empty-'));
    try {
      git(emptyRepo, ['init', '-b', 'main']);
      await assert.rejects(
        () => loadRepoSnapshot({ repoPath: emptyRepo }),
        (err: unknown) => {
          assert.ok(err instanceof GitLoadError);
          assert.equal(err.code, 'UNBORN_HEAD');
          assert.equal(err.httpStatus, 400);
          assert.match(err.message, /no commits yet|unborn HEAD/i);
          return true;
        }
      );
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  it('throws GitLoadError(GIT_NOT_FOUND) when git binary is unavailable on PATH', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'hypergit-nogit-'));
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = '';
      await assert.rejects(
        () => loadRepoSnapshot({ repoPath: tempDir }),
        (err: unknown) => {
          assert.ok(err instanceof GitLoadError);
          assert.equal(err.code, 'GIT_NOT_FOUND');
          assert.equal(err.httpStatus, 500);
          assert.match(err.message, /git binary/i);
          return true;
        }
      );
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves explicit --demo mode returning DEMO_REPOS[0]', async () => {
    const snapshot = await loadRepoSnapshot({ demo: true, repoPath: '/definitely/not/a/real/path' });
    assert.equal(snapshot.id, DEMO_REPOS[0].id);
    assert.equal(snapshot.fullName, DEMO_REPOS[0].fullName);
  });

  it('bridge GET /api/snapshot returns HTTP 400 JSON { error, code } for invalid, non-Git, and empty repos', async () => {
    const missingPath = join(tmpdir(), `hypergit-bridge-missing-${Date.now()}`);
    await withBridgeServer({ repoPath: missingPath }, async (baseUrl, headers) => {
      const res = await fetch(`${baseUrl}/api/snapshot`, { headers });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string; code: string };
      assert.equal(body.code, 'INVALID_REPO_PATH');
      assert.ok(body.error.length > 0);
    });

    const nonGitDir = mkdtempSync(join(tmpdir(), 'hypergit-bridge-nongit-'));
    try {
      await withBridgeServer({ repoPath: nonGitDir }, async (baseUrl, headers) => {
        const res = await fetch(`${baseUrl}/api/snapshot`, { headers });
        assert.equal(res.status, 400);
        const body = (await res.json()) as { error: string; code: string };
        assert.equal(body.code, 'NOT_A_GIT_REPO');
        assert.match(body.error, /not a Git repository/i);
      });
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }

    const emptyRepo = mkdtempSync(join(tmpdir(), 'hypergit-bridge-empty-'));
    try {
      git(emptyRepo, ['init', '-b', 'main']);
      await withBridgeServer({ repoPath: emptyRepo }, async (baseUrl, headers) => {
        const res = await fetch(`${baseUrl}/api/snapshot`, { headers });
        assert.equal(res.status, 400);
        const body = (await res.json()) as { error: string; code: string };
        assert.equal(body.code, 'UNBORN_HEAD');
        assert.match(body.error, /unborn HEAD/i);
      });
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  it('bridge GET /api/snapshot returns demo data in demo mode and bypasses cache with refresh=1', async () => {
    await withBridgeServer({ demo: true }, async (baseUrl, headers) => {
      const res = await fetch(`${baseUrl}/api/snapshot`, { headers });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { fullName: string };
      assert.equal(body.fullName, DEMO_REPOS[0].fullName);
    });

    const repoDir = mkdtempSync(join(tmpdir(), 'hypergit-bridge-refresh-'));
    try {
      git(repoDir, ['init', '-b', 'main']);
      writeFileSync(join(repoDir, 'a.txt'), 'one\n');
      git(repoDir, ['add', 'a.txt']);
      git(repoDir, ['commit', '-m', 'first commit']);

      await withBridgeServer({ repoPath: repoDir, cacheTtlMs: 60_000 }, async (baseUrl, headers) => {
        const initialRes = await fetch(`${baseUrl}/api/snapshot`, { headers });
        assert.equal(initialRes.status, 200);
        const initialSnap = (await initialRes.json()) as { dirtyCount: number; commits: Array<{ subject: string }> };
        assert.equal(initialSnap.dirtyCount, 0);
        assert.equal(initialSnap.commits[0].subject, 'first commit');

        // Create an untracked file (does not change HEAD or index mtime, so cache would normally return stale dirtyCount=0)
        writeFileSync(join(repoDir, 'untracked.txt'), 'new file\n');

        const cachedRes = await fetch(`${baseUrl}/api/snapshot`, { headers });
        const cachedSnap = (await cachedRes.json()) as { dirtyCount: number };
        assert.equal(cachedSnap.dirtyCount, 0);

        const refreshedRes = await fetch(`${baseUrl}/api/snapshot?refresh=1`, { headers });
        assert.equal(refreshedRes.status, 200);
        const refreshedSnap = (await refreshedRes.json()) as { dirtyCount: number };
        assert.equal(refreshedSnap.dirtyCount, 1);
      });
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
