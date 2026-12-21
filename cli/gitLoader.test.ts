import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import type { RepoSnapshot } from '../src/core/types.js';
import {
  createSnapshotLoader,
  DiffLoadError,
  type LoadRepoSnapshotOptions,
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

async function createTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hypergit-cache-test-'));
  await runGit(dir, ['init']);
  await runGit(dir, ['config', 'user.name', 'HyperGit Test']);
  await runGit(dir, ['config', 'user.email', 'test@hypergit.dev']);
  await writeFile(join(dir, 'README.md'), '# test repo\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function makeSnapshot(tag: string): RepoSnapshot {
  return {
    ...DEMO_REPOS[0],
    id: tag,
    name: tag
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSnapshotLoader signal-aware cache, ref-counted abort, and scoped eviction', () => {
  it('shares 1 underlying load and hits LRU cache across concurrent and sequential calls with distinct AbortSignals', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      const deferred = createDeferred<RepoSnapshot>();

      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: async () => {
          underlyingLoads += 1;
          return deferred.promise;
        }
      });

      // 5 concurrent callers with distinct AbortSignals should share 1 in-flight load.
      const concurrentCalls = Array.from({ length: 5 }, () => {
        const controller = new AbortController();
        return snapshotLoader.load({ repoPath: repoDir, signal: controller.signal });
      });

      // Let computeSnapshotCacheKey finish and register the inFlight load.
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 1);

      const expected = makeSnapshot('burst-1');
      deferred.resolve(expected);

      const concurrentResults = await Promise.all(concurrentCalls);
      for (const snap of concurrentResults) {
        assert.equal(snap.id, 'burst-1');
      }

      // 5 sequential callers with distinct AbortSignals should hit the LRU cache.
      for (let i = 0; i < 5; i += 1) {
        const controller = new AbortController();
        const snap = await snapshotLoader.load({ repoPath: repoDir, signal: controller.signal });
        assert.equal(snap.id, 'burst-1');
      }

      assert.equal(underlyingLoads, 1);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects immediately with AbortError for already-aborted signal without invoking loader', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: async () => {
          underlyingLoads += 1;
          return makeSnapshot('never');
        }
      });

      const controller = new AbortController();
      controller.abort('already-cancelled');

      await assert.rejects(
        () => snapshotLoader.load({ repoPath: repoDir, signal: controller.signal }),
        (err: Error) => {
          assert.equal(err.name, 'AbortError');
          assert.match(err.message, /already-cancelled/);
          return true;
        }
      );
      assert.equal(underlyingLoads, 0);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects only the cancelled caller when 1 of 2 concurrent signaled callers aborts', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      let sharedSignal: AbortSignal | undefined;
      const deferred = createDeferred<RepoSnapshot>();

      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: async (opts: LoadRepoSnapshotOptions) => {
          underlyingLoads += 1;
          sharedSignal = opts.signal;
          return deferred.promise;
        }
      });

      const controller1 = new AbortController();
      const controller2 = new AbortController();

      const p1 = snapshotLoader.load({ repoPath: repoDir, signal: controller1.signal });
      const p2 = snapshotLoader.load({ repoPath: repoDir, signal: controller2.signal });

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 1);
      assert.ok(sharedSignal, 'Expected shared AbortSignal passed to loader');

      controller1.abort('caller-1-cancelled');

      await assert.rejects(
        () => p1,
        (err: Error) => {
          assert.equal(err.name, 'AbortError');
          return true;
        }
      );
      assert.equal(sharedSignal.aborted, false, 'Shared signal must stay active while caller 2 waits');

      deferred.resolve(makeSnapshot('survivor'));
      const snap2 = await p2;
      assert.equal(snap2.id, 'survivor');

      // Cache should now be populated for subsequent calls.
      const snap3 = await snapshotLoader.load({
        repoPath: repoDir,
        signal: new AbortController().signal
      });
      assert.equal(snap3.id, 'survivor');
      assert.equal(underlyingLoads, 1);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('keeps shared load alive when a signaled caller aborts while an un-signaled caller is waiting', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      let sharedSignal: AbortSignal | undefined;
      const deferred = createDeferred<RepoSnapshot>();

      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: async (opts: LoadRepoSnapshotOptions) => {
          underlyingLoads += 1;
          sharedSignal = opts.signal;
          return deferred.promise;
        }
      });

      const controller = new AbortController();
      const unsignaledPromise = snapshotLoader.load({ repoPath: repoDir });
      const signaledPromise = snapshotLoader.load({ repoPath: repoDir, signal: controller.signal });

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 1);

      controller.abort('signaled-caller-aborted');

      await assert.rejects(
        () => signaledPromise,
        (err: Error) => {
          assert.equal(err.name, 'AbortError');
          return true;
        }
      );
      assert.equal(
        sharedSignal?.aborted,
        false,
        'Shared signal must not abort while an un-signaled caller is still waiting'
      );

      deferred.resolve(makeSnapshot('unsignaled-ok'));
      const result = await unsignaledPromise;
      assert.equal(result.id, 'unsignaled-ok');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('aborts shared signal and removes inFlight entry when all active signaled callers abort', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      const observedSignals: Array<AbortSignal | undefined> = [];
      let secondDeferred: Deferred<RepoSnapshot> | null = null;

      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: (opts: LoadRepoSnapshotOptions) => {
          underlyingLoads += 1;
          observedSignals.push(opts.signal);
          if (underlyingLoads === 1) {
            return new Promise<RepoSnapshot>((_resolve, reject) => {
              opts.signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('Shared load aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true }
              );
            });
          }
          secondDeferred = createDeferred<RepoSnapshot>();
          return secondDeferred.promise;
        }
      });

      const c1 = new AbortController();
      const c2 = new AbortController();

      const p1 = snapshotLoader.load({ repoPath: repoDir, signal: c1.signal });
      const p2 = snapshotLoader.load({ repoPath: repoDir, signal: c2.signal });

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 1);
      assert.equal(observedSignals[0]?.aborted, false);

      c1.abort('first-cancel');
      await assert.rejects(() => p1, (err: Error) => err.name === 'AbortError');
      assert.equal(observedSignals[0]?.aborted, false);

      c2.abort('second-cancel');
      await assert.rejects(() => p2, (err: Error) => err.name === 'AbortError');
      assert.equal(observedSignals[0]?.aborted, true, 'Shared signal must abort once waiters reach 0');

      // A subsequent request must start a fresh load rather than joining the aborted inFlight entry.
      const p3 = snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 2);
      assert.equal(observedSignals[1]?.aborted, false);

      secondDeferred!.resolve(makeSnapshot('fresh-after-abort'));
      const snap3 = await p3;
      assert.equal(snap3.id, 'fresh-after-abort');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('preserves sibling scopes on unchanged repo and invalidates stale entries when HEAD or index changes', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: async (opts: LoadRepoSnapshotOptions) => {
          underlyingLoads += 1;
          return makeSnapshot(`load-${underlyingLoads}-limit-${opts.limit ?? 'default'}-staged-${Boolean(opts.stagedOnly)}`);
        }
      });

      // Scope A (default)
      const a1 = await snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      assert.equal(underlyingLoads, 1);

      // Scope B (limit: 20)
      const b1 = await snapshotLoader.load({
        repoPath: repoDir,
        limit: 20,
        signal: new AbortController().signal
      });
      assert.equal(underlyingLoads, 2);

      // Reload Scope A -> must hit cache (sibling scope preserved)
      const a2 = await snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      assert.equal(a2.id, a1.id);
      assert.equal(underlyingLoads, 2);

      // Scope C (stagedOnly: true)
      await snapshotLoader.load({
        repoPath: repoDir,
        stagedOnly: true,
        signal: new AbortController().signal
      });
      assert.equal(underlyingLoads, 3);

      // Reload Scope B -> must still hit cache
      const b2 = await snapshotLoader.load({
        repoPath: repoDir,
        limit: 20,
        signal: new AbortController().signal
      });
      assert.equal(b2.id, b1.id);
      assert.equal(underlyingLoads, 3);

      // Mutate index (git add) -> state prefix changes; new load evicts stale entries for repoRoot.
      await writeFile(join(repoDir, 'new-file.txt'), 'hello\n', 'utf8');
      await runGit(repoDir, ['add', 'new-file.txt']);

      const aAfterIndex = await snapshotLoader.load({
        repoPath: repoDir,
        signal: new AbortController().signal
      });
      assert.notEqual(aAfterIndex.id, a1.id);
      assert.equal(underlyingLoads, 4);

      // Scope B for the old index must also miss and reload.
      const bAfterIndex = await snapshotLoader.load({
        repoPath: repoDir,
        limit: 20,
        signal: new AbortController().signal
      });
      assert.notEqual(bAfterIndex.id, b1.id);
      assert.equal(underlyingLoads, 5);

      // Mutate HEAD (git commit) -> state prefix changes again.
      await runGit(repoDir, ['commit', '-m', 'second commit']);
      const aAfterCommit = await snapshotLoader.load({
        repoPath: repoDir,
        signal: new AbortController().signal
      });
      assert.notEqual(aAfterCommit.id, aAfterIndex.id);
      assert.equal(underlyingLoads, 6);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('prevents stale inFlight completion from populating cache after invalidate(repoPath) or clear()', async () => {
    const repoDir = await createTempGitRepo();
    try {
      let underlyingLoads = 0;
      const deferreds: Array<Deferred<RepoSnapshot>> = [];

      const snapshotLoader = createSnapshotLoader({
        ttlMs: 5_000,
        loader: () => {
          underlyingLoads += 1;
          const d = createDeferred<RepoSnapshot>();
          deferreds.push(d);
          return d.promise;
        }
      });

      // Start load 1
      const p1 = snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 1);

      // Invalidate while load 1 is still in-flight
      await snapshotLoader.invalidate?.(repoDir);

      // Resolve load 1 -> caller 1 gets its snapshot, but cache must NOT be populated
      deferreds[0].resolve(makeSnapshot('stale-1'));
      const snap1 = await p1;
      assert.equal(snap1.id, 'stale-1');

      // Next load must miss cache and invoke loader again
      const p2 = snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 2);

      // Call clear() while load 2 is still in-flight
      snapshotLoader.clear?.();

      // Resolve load 2 -> caller 2 gets its snapshot, but cache must NOT be populated
      deferreds[1].resolve(makeSnapshot('stale-2'));
      const snap2 = await p2;
      assert.equal(snap2.id, 'stale-2');

      // Next load must miss cache and invoke loader a 3rd time
      const p3 = snapshotLoader.load({ repoPath: repoDir, signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(underlyingLoads, 3);

      deferreds[2].resolve(makeSnapshot('fresh-3'));
      const snap3 = await p3;
      assert.equal(snap3.id, 'fresh-3');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
