import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DiffLoadError, loadRepoSnapshot, runGit, runGitStreaming } from './gitLoader.js';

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

  it('populates upstream, ahead, and behind for tracked branches and leaves upstream unset for unpublished branches', async () => {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Loader Dev',
      GIT_AUTHOR_EMAIL: 'loader@example.com',
      GIT_COMMITTER_NAME: 'Loader Dev',
      GIT_COMMITTER_EMAIL: 'loader@example.com'
    };
    const git = (cwd: string, args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: gitEnv }).trim();

    const baseDir = mkdtempSync(join(tmpdir(), 'hypergit-loader-upstream-'));
    const bareDir = join(baseDir, 'remote.git');
    const repoA = join(baseDir, 'repo-a');
    const repoB = join(baseDir, 'repo-b');
    try {
      git(baseDir, ['init', '--bare', bareDir]);
      git(baseDir, ['clone', bareDir, repoA]);
      git(repoA, ['checkout', '-b', 'main']);
      writeFileSync(join(repoA, 'README.md'), '# init\n');
      git(repoA, ['add', 'README.md']);
      git(repoA, ['commit', '-m', 'initial commit']);
      git(repoA, ['push', '-u', 'origin', 'main']);

      // Clone second copy and push 2 commits to remote so repoA will be behind by 2 after fetch.
      git(baseDir, ['clone', bareDir, repoB]);
      git(repoB, ['checkout', 'main']);
      writeFileSync(join(repoB, 'b1.txt'), 'one\n');
      git(repoB, ['add', 'b1.txt']);
      git(repoB, ['commit', '-m', 'remote commit 1']);
      writeFileSync(join(repoB, 'b2.txt'), 'two\n');
      git(repoB, ['add', 'b2.txt']);
      git(repoB, ['commit', '-m', 'remote commit 2']);
      git(repoB, ['push', 'origin', 'main']);

      // Make 1 local commit on repoA main and fetch -> ahead=1, behind=2
      writeFileSync(join(repoA, 'a1.txt'), 'local\n');
      git(repoA, ['add', 'a1.txt']);
      git(repoA, ['commit', '-m', 'local commit 1']);
      git(repoA, ['fetch', 'origin']);

      // Also create an unpublished local branch
      git(repoA, ['branch', 'feat/unpublished']);

      const snapshot = await loadRepoSnapshot({ repoPath: repoA, demo: false });
      const mainBranch = snapshot.branches.find((b) => b.name === 'main');
      const unpubBranch = snapshot.branches.find((b) => b.name === 'feat/unpublished');

      assert.ok(mainBranch, 'expected main branch');
      assert.equal(mainBranch.upstream, 'origin/main');
      assert.equal(mainBranch.ahead, 1);
      assert.equal(mainBranch.behind, 2);

      assert.ok(unpubBranch, 'expected unpublished branch');
      assert.equal(unpubBranch.upstream, undefined);
      assert.equal(unpubBranch.ahead, undefined);
      assert.equal(unpubBranch.behind, undefined);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
