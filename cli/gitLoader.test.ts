import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DiffLoadError, runGit, runGitStreaming } from './gitLoader.js';

describe('hypergit gitLoader timeout and SIGKILL escalation', () => {
  it('sets GIT_TERMINAL_PROMPT=0 in runGit and runGitStreaming', async () => {
    const out1 = await runGit(
      process.cwd(),
      ['-e', "process.stdout.write(process.env.GIT_TERMINAL_PROMPT || '')"],
      { gitBin: process.execPath, timeoutMs: 2000 },
    );
    assert.equal(out1, '0');

    const out2 = await runGitStreaming(
      process.cwd(),
      ['-e', "process.stdout.write(process.env.GIT_TERMINAL_PROMPT || '')"],
      1024,
      { gitBin: process.execPath, timeoutMs: 2000 },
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
          { gitBin: process.execPath, timeoutMs: 100, killGraceMs: 100 },
        ),
      (err: NodeJS.ErrnoException & { killed?: boolean }) => {
        assert.equal(err.code, 'ETIMEDOUT');
        assert.equal(err.killed, true);
        assert.match(err.message, /timed out/i);
        return true;
      },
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
          { gitBin: process.execPath, timeoutMs: 100, killGraceMs: 100 },
        ),
      (err: DiffLoadError & { code?: string; killed?: boolean }) => {
        assert.ok(err instanceof DiffLoadError);
        assert.equal(err.code, 'ETIMEDOUT');
        assert.equal(err.killed, true);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000);

    await assert.rejects(
      () =>
        runGitStreaming(
          process.cwd(),
          [
            '-e',
            "process.on('SIGTERM', () => {}); process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000);",
          ],
          512,
          { gitBin: process.execPath, timeoutMs: 5000, killGraceMs: 100 },
        ),
      (err: DiffLoadError) => {
        assert.ok(err instanceof DiffLoadError);
        assert.match(err.message, /exceeded limit/i);
        return true;
      },
    );
  });
});
