import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEMO_REPOS } from './demoRepo.js';
import {
  analyzeSecretRisk,
  analyzeSecretRiskTs,
  computeGraphLanes,
  computeGraphLanesTs,
  getEngineBackendId,
  getNativeLoadDiagnostics,
  parseUnifiedDiff,
  parseUnifiedDiffTs,
  resetNativeEngineCache
} from './engine.js';

interface SharedVector {
  id: string;
  parts: string[];
  expected: Array<{ ruleId: string; severity: string }>;
}

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '../../..');
const nativeAddonPath = resolve(repoRoot, 'rust/hypergit_core.node');
const vectorsPath = resolve(repoRoot, 'test-vectors/secret-scanner-vectors.json');

const SAMPLE_DIFF = [
  'diff --git a/src/old.rs b/src/new.rs',
  'index 1111111..2222222 100644',
  '--- a/src/old.rs',
  '+++ b/src/new.rs',
  '@@ -1,3 +1,4 @@',
  ' fn main() {',
  '-    println!("old");',
  '+    println!("new");',
  '+    println!("extra");',
  ' }',
  'diff --git a/config/app.yml b/config/app.yml',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/config/app.yml',
  '@@ -0,0 +1,2 @@',
  '+name: hypergit',
  '+mode: native',
  'diff --git a/legacy.md b/legacy.md',
  'deleted file mode 100644',
  '--- a/legacy.md',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-# deprecated'
].join('\n');

describe('hypergit phase2-rust / phase1-ts parity and fallback', () => {
  it('falls back cleanly to phase1-ts when native addon is disabled or absent', () => {
    const prevBackend = process.env.HYPERGIT_BACKEND;
    const prevPath = process.env.HYPERGIT_NATIVE_PATH;
    const prevStderrWrite = process.stderr.write.bind(process.stderr);
    const stderrChunks: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    try {
      process.env.HYPERGIT_BACKEND = 'phase1-ts';
      resetNativeEngineCache();
      assert.equal(getEngineBackendId(), 'phase1-ts');
      assert.equal(getNativeLoadDiagnostics(), null);

      delete process.env.HYPERGIT_BACKEND;
      const missingPath = resolve(repoRoot, 'rust/nonexistent_addon.node');
      process.env.HYPERGIT_NATIVE_PATH = missingPath;
      resetNativeEngineCache();
      assert.equal(getEngineBackendId(), 'phase1-ts');
      const diagnostics = getNativeLoadDiagnostics();
      assert.ok(diagnostics);
      assert.equal(diagnostics.attempts.length, 1);
      assert.equal(diagnostics.attempts[0].path, missingPath);
      assert.equal(diagnostics.attempts[0].existsOnDisk, false);
    } finally {
      process.stderr.write = prevStderrWrite;
      if (prevBackend === undefined) delete process.env.HYPERGIT_BACKEND;
      else process.env.HYPERGIT_BACKEND = prevBackend;
      if (prevPath === undefined) delete process.env.HYPERGIT_NATIVE_PATH;
      else process.env.HYPERGIT_NATIVE_PATH = prevPath;
      resetNativeEngineCache();
    }
  });

  it('fails closed under HYPERGIT_BACKEND=phase2-rust when native addon path is missing or invalid', () => {
    const prevBackend = process.env.HYPERGIT_BACKEND;
    const prevPath = process.env.HYPERGIT_NATIVE_PATH;
    const tempDir = mkdtempSync(join(tmpdir(), 'hypergit-invalid-addon-'));
    const invalidAddonPath = join(tempDir, 'invalid_addon.node');
    writeFileSync(invalidAddonPath, 'not a valid native binary', 'utf8');

    try {
      const missingPath = join(tempDir, 'missing_addon.node');
      process.env.HYPERGIT_BACKEND = 'phase2-rust';
      process.env.HYPERGIT_NATIVE_PATH = missingPath;
      resetNativeEngineCache();

      assert.throws(
        () => getEngineBackendId(),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HYPERGIT_BACKEND=phase2-rust/);
          assert.ok(err.message.includes(missingPath));
          return true;
        }
      );

      // Repeated calls without resetting cache must continue to fail closed.
      assert.throws(() => getEngineBackendId(), /HYPERGIT_BACKEND=phase2-rust/);

      const missingDiagnostics = getNativeLoadDiagnostics();
      assert.ok(missingDiagnostics);
      assert.equal(Object.isFrozen(missingDiagnostics), true);
      assert.equal(missingDiagnostics.requestedBackend, 'phase2-rust');
      assert.equal(missingDiagnostics.nativePathEnv, missingPath);
      assert.equal(missingDiagnostics.attempts.length, 1);
      assert.equal(missingDiagnostics.attempts[0].path, missingPath);
      assert.equal(missingDiagnostics.attempts[0].existsOnDisk, false);
      assert.ok(missingDiagnostics.attempts[0].error.length > 0);

      // Existing file on disk that cannot be loaded as a native addon.
      process.env.HYPERGIT_NATIVE_PATH = invalidAddonPath;
      resetNativeEngineCache();

      assert.throws(
        () => getEngineBackendId(),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HYPERGIT_BACKEND=phase2-rust/);
          assert.ok(err.message.includes(invalidAddonPath));
          return true;
        }
      );

      const invalidDiagnostics = getNativeLoadDiagnostics();
      assert.ok(invalidDiagnostics);
      assert.equal(invalidDiagnostics.attempts.length, 1);
      assert.equal(invalidDiagnostics.attempts[0].path, invalidAddonPath);
      assert.equal(invalidDiagnostics.attempts[0].existsOnDisk, true);
      assert.ok(invalidDiagnostics.attempts[0].error.length > 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      if (prevBackend === undefined) delete process.env.HYPERGIT_BACKEND;
      else process.env.HYPERGIT_BACKEND = prevBackend;
      if (prevPath === undefined) delete process.env.HYPERGIT_NATIVE_PATH;
      else process.env.HYPERGIT_NATIVE_PATH = prevPath;
      resetNativeEngineCache();
    }
  });

  it('logs a one-time stderr warning and falls back to phase1-ts on invalid HYPERGIT_NATIVE_PATH in default mode', () => {
    const prevBackend = process.env.HYPERGIT_BACKEND;
    const prevPath = process.env.HYPERGIT_NATIVE_PATH;
    const prevStderrWrite = process.stderr.write.bind(process.stderr);
    const stderrChunks: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    const tempDir = mkdtempSync(join(tmpdir(), 'hypergit-warn-addon-'));
    const invalidAddonPath = join(tempDir, 'corrupt_addon.node');
    writeFileSync(invalidAddonPath, 'corrupt native payload', 'utf8');

    try {
      delete process.env.HYPERGIT_BACKEND;
      process.env.HYPERGIT_NATIVE_PATH = invalidAddonPath;
      resetNativeEngineCache();

      assert.equal(getEngineBackendId(), 'phase1-ts');
      assert.equal(getEngineBackendId(), 'phase1-ts');

      assert.equal(stderrChunks.length, 1);
      assert.ok(stderrChunks[0].includes(invalidAddonPath));
      assert.ok(stderrChunks[0].includes('phase1-ts'));

      const diagnostics = getNativeLoadDiagnostics();
      assert.ok(diagnostics);
      assert.equal(diagnostics.requestedBackend, null);
      assert.equal(diagnostics.nativePathEnv, invalidAddonPath);
      assert.equal(diagnostics.attempts.length, 1);
      assert.equal(diagnostics.attempts[0].existsOnDisk, true);
    } finally {
      process.stderr.write = prevStderrWrite;
      rmSync(tempDir, { recursive: true, force: true });
      if (prevBackend === undefined) delete process.env.HYPERGIT_BACKEND;
      else process.env.HYPERGIT_BACKEND = prevBackend;
      if (prevPath === undefined) delete process.env.HYPERGIT_NATIVE_PATH;
      else process.env.HYPERGIT_NATIVE_PATH = prevPath;
      resetNativeEngineCache();
    }
  });

  it('produces identical diff, graph, and secret outputs between phase2-rust and phase1-ts', () => {
    resetNativeEngineCache();
    const requireNative =
      process.env.HYPERGIT_BACKEND === 'phase2-rust' ||
      (process.env.CI === 'true' && process.env.HYPERGIT_BACKEND !== 'phase1-ts');
    const expectedBackend = requireNative
      ? 'phase2-rust'
      : process.env.HYPERGIT_BACKEND === 'phase1-ts'
        ? 'phase1-ts'
        : existsSync(nativeAddonPath)
          ? 'phase2-rust'
          : 'phase1-ts';
    assert.equal(getEngineBackendId(), expectedBackend);

    // 1. Diff parsing parity
    const parsedActive = parseUnifiedDiff(SAMPLE_DIFF);
    const parsedTs = parseUnifiedDiffTs(SAMPLE_DIFF);
    assert.deepEqual(parsedActive, parsedTs);
    assert.equal(parsedActive.length, 3);
    assert.equal(parsedActive[0].status, 'renamed');
    assert.equal(parsedActive[0].oldPath, 'src/old.rs');
    assert.equal(parsedActive[0].language, 'rust');
    assert.equal(parsedActive[1].status, 'added');
    assert.equal(parsedActive[1].language, 'yaml');
    assert.equal(parsedActive[2].status, 'deleted');
    assert.equal(parsedActive[2].language, 'markdown');

    // 2. Graph lane layout parity on DEMO_REPOS commits
    for (const demoRepo of DEMO_REPOS) {
      const graphActive = computeGraphLanes(demoRepo.commits);
      const graphTs = computeGraphLanesTs(demoRepo.commits);
      assert.deepEqual(graphActive, graphTs);
      assert.ok(graphActive.length > 0);

      // 3. Secret risk parity on DEMO_REPOS files
      const headCommit = demoRepo.commits[0];
      const reportActive = analyzeSecretRisk(headCommit.files, { commitSha: headCommit.shortSha });
      const reportTs = analyzeSecretRiskTs(headCommit.files, { commitSha: headCommit.shortSha });
      assert.deepEqual(reportActive, reportTs);
    }

    // 4. Secret scanner shared vector parity (exact full-report equality)
    const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as SharedVector[];
    for (const vector of vectors) {
      const input = vector.parts.join('');
      const vActive = analyzeSecretRisk([], { rawSnippet: input });
      const vTs = analyzeSecretRiskTs([], { rawSnippet: input });
      assert.deepEqual(vActive, vTs, `Parity mismatch on shared vector '${vector.id}'`);
    }
  });
});
