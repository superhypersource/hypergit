import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEMO_REPOS } from './demoRepo.js';
import {
  analyzeSecretRisk,
  analyzeSecretRiskTs,
  computeGraphLanes,
  computeGraphLanesTs,
  getEngineBackendId,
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
    try {
      process.env.HYPERGIT_BACKEND = 'phase1-ts';
      resetNativeEngineCache();
      assert.equal(getEngineBackendId(), 'phase1-ts');

      delete process.env.HYPERGIT_BACKEND;
      process.env.HYPERGIT_NATIVE_PATH = resolve(repoRoot, 'rust/nonexistent_addon.node');
      resetNativeEngineCache();
      // If real addon is not built, this falls back to phase1-ts; when built it loads the default path.
      const id = getEngineBackendId();
      assert.ok(id === 'phase1-ts' || id === 'phase2-rust');
    } finally {
      if (prevBackend === undefined) delete process.env.HYPERGIT_BACKEND;
      else process.env.HYPERGIT_BACKEND = prevBackend;
      if (prevPath === undefined) delete process.env.HYPERGIT_NATIVE_PATH;
      else process.env.HYPERGIT_NATIVE_PATH = prevPath;
      resetNativeEngineCache();
    }
  });

  it('produces identical diff, graph, and secret outputs between phase2-rust and phase1-ts', (t) => {
    const requireNative = process.env.HYPERGIT_REQUIRE_NATIVE === '1';
    const hasNativeAddon = existsSync(nativeAddonPath);

    if (!hasNativeAddon) {
      if (requireNative) {
        assert.fail(
          `Native addon missing at ${nativeAddonPath}. Run "npm run build:native" before running native parity tests.`
        );
      }
      t.skip(
        `Native addon not built at ${nativeAddonPath}. Run "npm run build:native" or "npm run test:native" to verify phase2-rust parity.`
      );
      return;
    }

    resetNativeEngineCache();
    assert.equal(
      getEngineBackendId(),
      'phase2-rust',
      `Expected phase2-rust backend when ${nativeAddonPath} is present, but loaded phase1-ts.`
    );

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
