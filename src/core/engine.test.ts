import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEMO_REPOS } from './demoRepo.js';
import {
  analyzeSecretRisk,
  computeGraphLanes,
  detectLanguage,
  evaluatePrReview,
  executeHyperAction,
  parseUnifiedDiff,
  shannonEntropy
} from './engine.js';
import type { CommitNode } from './types.js';

describe('hypergit core engine', () => {
  it('computeGraphLanes assigns deterministic lanes and merge edges', () => {
    const commits: CommitNode[] = [
      {
        sha: 'aaa1111',
        shortSha: 'aaa1111',
        parents: ['bbb2222', 'ccc3333'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        timestamp: '2026-01-01T00:00:00Z',
        relativeTime: '1m ago',
        subject: 'Merge feature into main',
        refs: ['HEAD -> main'],
        signed: true,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      },
      {
        sha: 'bbb2222',
        shortSha: 'bbb2222',
        parents: ['ddd4444'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        timestamp: '2026-01-01T00:00:00Z',
        relativeTime: '2m ago',
        subject: 'Main branch commit',
        refs: [],
        signed: true,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      },
      {
        sha: 'ccc3333',
        shortSha: 'ccc3333',
        parents: ['ddd4444'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        timestamp: '2026-01-01T00:00:00Z',
        relativeTime: '3m ago',
        subject: 'Feature branch commit',
        refs: ['feat/test'],
        signed: true,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      },
      {
        sha: 'ddd4444',
        shortSha: 'ddd4444',
        parents: [],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        timestamp: '2026-01-01T00:00:00Z',
        relativeTime: '4m ago',
        subject: 'Initial commit',
        refs: [],
        signed: true,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      }
    ];

    const rows = computeGraphLanes(commits);
    assert.equal(rows.length, 4);
    assert.equal(rows[0].lane, 0);
    assert.equal(rows[0].edges.length, 2);
    assert.equal(rows[0].edges[1].isMerge, true);
    assert.equal(rows[1].lane, 0);
    assert.equal(rows[2].lane, 1);
  });

  it('parseUnifiedDiff parses files, hunks, additions, and deletions', () => {
    const rawDiff = [
      'diff --git a/src/sample.ts b/src/sample.ts',
      'index 1111111..2222222 100644',
      '--- a/src/sample.ts',
      '+++ b/src/sample.ts',
      '@@ -1,2 +1,3 @@',
      ' export const a = 1;',
      '-export const b = 2;',
      '+export const b = 3;',
      '+export const c = 4;'
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/sample.ts');
    assert.equal(files[0].language, 'typescript');
    assert.equal(files[0].additions, 2);
    assert.equal(files[0].deletions, 1);
    assert.equal(files[0].hunks.length, 1);
  });

  it('detectLanguage maps common extensions accurately', () => {
    assert.equal(detectLanguage('src/app.tsx'), 'typescript');
    assert.equal(detectLanguage('rust/src/lib.rs'), 'rust');
    assert.equal(detectLanguage('.github/workflows/ci.yml'), 'yaml');
    assert.equal(detectLanguage('README.md'), 'markdown');
  });

  it('shannonEntropy and analyzeSecretRisk detect synthetic tokens and redact output', () => {
    assert.equal(shannonEntropy(''), 0);
    assert.ok(shannonEntropy('aB3dE6fG9hI2jK5lM8nO1pQ4') > 3.5);

    const clean = analyzeSecretRisk([], { rawSnippet: 'const mode = "production";\n' });
    assert.equal(clean.passed, true);
    assert.equal(clean.findings.length, 0);

    // Construct synthetic token dynamically so static secret scanners do not flag this test fixture
    const syntheticPat = ['ghp', '_A1b2C3d4E5f6G7h8I9j0K1l2'].join('');
    const flagged = analyzeSecretRisk([], { rawSnippet: `TOKEN="${syntheticPat}"` });
    assert.equal(flagged.passed, false);
    assert.equal(flagged.criticalCount, 1);
    assert.equal(flagged.findings[0].ruleId, 'HYP-SEC-001');
    assert.ok(flagged.findings[0].redactedPreview.includes('****'));
    assert.ok(!flagged.findings[0].redactedPreview.includes(syntheticPat));
  });

  it('evaluatePrReview and executeHyperAction work cleanly on the demo repo', () => {
    const repo = DEMO_REPOS[0];
    const headCommit = repo.commits[0];
    const secretReport = analyzeSecretRisk(headCommit.files, { commitSha: headCommit.sha });
    const review = evaluatePrReview(repo, headCommit, secretReport);

    assert.ok(review.gates.length >= 4);
    assert.equal(review.filesChanged, headCommit.files.length);

    const inspectResult = executeHyperAction(repo, 'inspect_repo');
    assert.equal(inspectResult.action, 'inspect_repo');
    assert.equal(inspectResult.mcpTool, 'hypergit_inspect_repo');
    assert.ok(inspectResult.tuiText.length > 0);
  });
});
