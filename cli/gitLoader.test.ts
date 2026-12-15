import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DiffLoadError,
  createSnapshotLoader,
  loadRepoSnapshot,
  runGit,
  runGitStreaming
} from './gitLoader.js';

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

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hypergit-loader-test-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Loader Test Dev',
    GIT_AUTHOR_EMAIL: 'loader-test@example.com',
    GIT_COMMITTER_NAME: 'Loader Test Dev',
    GIT_COMMITTER_EMAIL: 'loader-test@example.com'
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe', env });
  return dir;
}

function commitFile(repoDir: string, fileName: string, content: string, message: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Loader Test Dev',
    GIT_AUTHOR_EMAIL: 'loader-test@example.com',
    GIT_COMMITTER_NAME: 'Loader Test Dev',
    GIT_COMMITTER_EMAIL: 'loader-test@example.com'
  };
  writeFileSync(join(repoDir, fileName), content);
  execFileSync('git', ['add', fileName], { cwd: repoDir, stdio: 'pipe', env });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'pipe', env });
}

describe('hypergit gitLoader patch-scope flags and cache-key isolation', () => {
  it('skips commit patches when includeCommitPatches is false and skips commit log when includeCommits is false', async () => {
    const repoDir = createTempGitRepo();
    const binDir = mkdtempSync(join(tmpdir(), 'hypergit-git-shim-'));
    const logFile = join(binDir, 'git-calls.log');
    const prevPath = process.env.PATH ?? '';
    try {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const filler = 'export const line = "0123456789abcdef0123456789abcdef0123456789abcdef";\n';
      commitFile(repoDir, 'big.ts', filler.repeat(Math.ceil((320 * 1024) / filler.length)), 'large commit');

      // Install a lightweight git wrapper that logs every invocation.
      const shimPath = join(binDir, 'git');
      writeFileSync(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`
      );
      chmodSync(shimPath, 0o755);
      process.env.PATH = `${binDir}:${prevPath}`;

      // 1. includeCommitPatches: false -> commit metadata loaded, files empty, zero `git log -n 5 -p`, no DiffLoadError
      writeFileSync(logFile, '');
      const patchless = await loadRepoSnapshot({
        repoPath: repoDir,
        includeCommitPatches: false,
        maxDiffBytes: 262_144
      });
      const patchlessCalls = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      assert.equal(patchless.commits.length, 1);
      assert.equal(patchless.commits[0].subject, 'large commit');
      assert.deepEqual(patchless.commits[0].files, []);
      assert.equal(
        patchlessCalls.some((c) => c.includes('log -n 5 -p')),
        false,
        `Expected zero git log -n 5 -p calls, saw: ${patchlessCalls.join('; ')}`
      );
      assert.equal(
        patchlessCalls.some((c) => c.startsWith('log -n 12 ')),
        true,
        'Expected commit metadata log call when includeCommits defaults to true'
      );

      // 2. includeCommitPatches: false, includeCommits: false -> zero git log calls, fallback commit returned
      writeFileSync(logFile, '');
      const metadataOnly = await loadRepoSnapshot({
        repoPath: repoDir,
        includeCommitPatches: false,
        includeCommits: false,
        maxDiffBytes: 262_144
      });
      const metadataCalls = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      assert.equal(metadataOnly.headBranch, 'main');
      assert.equal(metadataOnly.commits.length, 1);
      assert.equal(metadataOnly.commits[0].subject, '(unborn HEAD)');
      assert.deepEqual(metadataOnly.commits[0].files, []);
      assert.equal(
        metadataCalls.some((c) => c.startsWith('log ')),
        false,
        `Expected zero git log calls when includeCommits is false, saw: ${metadataCalls.join('; ')}`
      );

      // 3. Default options still load commit patches and enforce maxDiffBytes
      await assert.rejects(
        () => loadRepoSnapshot({ repoPath: repoDir, maxDiffBytes: 262_144 }),
        DiffLoadError
      );
    } finally {
      process.env.PATH = prevPath;
      rmSync(binDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('isolates patchless and full-patch snapshots under distinct cache keys in createSnapshotLoader', async () => {
    const repoDir = createTempGitRepo();
    try {
      commitFile(repoDir, 'hello.ts', 'export const hello = "world";\n', 'add hello.ts');

      let loadCount = 0;
      const loader = createSnapshotLoader({
        ttlMs: 10_000,
        loader: async (opts) => {
          loadCount++;
          return loadRepoSnapshot(opts);
        }
      });

      // Warm cache with metadata-only (inspect_repo) snapshot
      const metaSnap = await loader.load({
        repoPath: repoDir,
        includeCommitPatches: false,
        includeCommits: false
      });
      assert.equal(metaSnap.commits[0].files.length, 0);
      assert.equal(loadCount, 1);

      // Repeat metadata-only hits cache
      await loader.load({
        repoPath: repoDir,
        includeCommitPatches: false,
        includeCommits: false
      });
      assert.equal(loadCount, 1);

      // branch_graph scope (includeCommitPatches: false, includeCommits: true) must miss cache
      const graphSnap = await loader.load({
        repoPath: repoDir,
        includeCommitPatches: false
      });
      assert.equal(loadCount, 2);
      assert.equal(graphSnap.commits[0].subject, 'add hello.ts');
      assert.equal(graphSnap.commits[0].files.length, 0);

      // Full-patch scope (visual_diff / default) must miss cache and load commit files
      const fullSnap = await loader.load({ repoPath: repoDir });
      assert.equal(loadCount, 3);
      assert.equal(fullSnap.commits[0].subject, 'add hello.ts');
      assert.equal(fullSnap.commits[0].files.length, 1);
      assert.equal(fullSnap.commits[0].files[0].path, 'hello.ts');

      // Explicit true flags hit the same cache key as omitted default flags
      const explicitFullSnap = await loader.load({
        repoPath: repoDir,
        includeCommitPatches: true,
        includeCommits: true
      });
      assert.equal(loadCount, 3);
      assert.equal(explicitFullSnap.commits[0].files.length, 1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
