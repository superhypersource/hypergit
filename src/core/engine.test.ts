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
  renderTuiOutput,
  resolveAdaptiveSyncAction,
  shannonEntropy
} from './engine.js';
import type {
  BranchActionResult,
  CommitActionResult,
  CommitNode,
  RepoSnapshot,
  StageActionResult
} from './types.js';

function makeCommit(partial: Partial<CommitNode> & { sha: string; subject: string }): CommitNode {
  return {
    shortSha: partial.sha.slice(0, 7),
    parents: [],
    author: 'Test Author',
    authorHandle: '@test',
    timestamp: '2026-01-01T00:00:00Z',
    relativeTime: '1m ago',
    refs: [],
    signed: false,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    ...partial
  };
}

describe('src/core/engine.ts unit tests', () => {
  it('computes deterministic DAG lanes and merge edges', () => {
    const commits: CommitNode[] = [
      makeCommit({ sha: 'aaaa1111', parents: ['bbbb2222', 'cccc3333'], subject: 'merge feat' }),
      makeCommit({ sha: 'cccc3333', parents: ['dddd4444'], subject: 'feat commit' }),
      makeCommit({ sha: 'bbbb2222', parents: ['dddd4444'], subject: 'main commit' }),
      makeCommit({ sha: 'dddd4444', parents: [], subject: 'root commit' })
    ];

    const rows = computeGraphLanes(commits);
    assert.equal(rows.length, 4);
    assert.equal(rows[0].lane, 0);
    assert.equal(rows[0].edges.length, 2);
    assert.equal(rows[0].edges[0].isMerge, false);
    assert.equal(rows[0].edges[1].isMerge, true);
    assert.equal(rows[1].lane, 1);
    assert.equal(rows[2].lane, 0);
    assert.equal(rows[3].row, 3);
  });

  it('parses unified diffs across added, modified, deleted, and renamed files', () => {
    const rawDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,4 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
      ' export { a, b };',
      'diff --git a/old.rs b/new.rs',
      '--- a/old.rs',
      '+++ b/new.rs',
      '@@ -1,1 +1,1 @@',
      '-fn old() {}',
      '+fn renamed() {}',
      'diff --git a/added.md b/added.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/added.md',
      '@@ -0,0 +1,2 @@',
      '+# Hello',
      '+World',
      'diff --git a/removed.json b/removed.json',
      'deleted file mode 100644',
      '--- a/removed.json',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-{}'
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    assert.equal(files.length, 4);

    assert.equal(files[0].path, 'src/app.ts');
    assert.equal(files[0].status, 'modified');
    assert.equal(files[0].language, 'typescript');
    assert.equal(files[0].additions, 2);
    assert.equal(files[0].deletions, 1);

    assert.equal(files[1].path, 'new.rs');
    assert.equal(files[1].oldPath, 'old.rs');
    assert.equal(files[1].status, 'renamed');
    assert.equal(files[1].language, 'rust');

    assert.equal(files[2].path, 'added.md');
    assert.equal(files[2].status, 'added');
    assert.equal(files[2].additions, 2);

    assert.equal(files[3].path, 'removed.json');
    assert.equal(files[3].status, 'deleted');
    assert.equal(files[3].deletions, 1);

    assert.equal(detectLanguage('styles.css'), 'css');
    assert.equal(detectLanguage('workflow.yml'), 'yaml');
    assert.equal(detectLanguage('logo.svg'), 'svg');
    assert.equal(detectLanguage('README'), 'text');
  });

  it('calculates Shannon entropy and detects secrets while ignoring deleted lines', () => {
    assert.equal(shannonEntropy(''), 0);
    assert.equal(shannonEntropy('aaaaaaaaaa'), 0);
    assert.ok(shannonEntropy('aB3$xY9!pQ7@mN2#') > 3.5);

    const fakeToken = ['ghp_', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('');
    const diffWithDeletedSecret = parseUnifiedDiff(
      [
        'diff --git a/secret.ts b/secret.ts',
        '--- a/secret.ts',
        '+++ b/secret.ts',
        '@@ -1,1 +1,1 @@',
        `-const old = "${fakeToken}";`,
        '+const safe = process.env.TOKEN;'
      ].join('\n')
    );

    const cleanReport = analyzeSecretRisk(diffWithDeletedSecret);
    assert.equal(cleanReport.passed, true);
    assert.equal(cleanReport.findings.length, 0);

    const snippetReport = analyzeSecretRisk([], { rawSnippet: `token="${fakeToken}"` });
    assert.equal(snippetReport.passed, false);
    assert.equal(snippetReport.criticalCount, 1);
    assert.ok(snippetReport.findings[0].redactedPreview.includes('****'));
    assert.ok(!snippetReport.findings[0].redactedPreview.includes(fakeToken));
  });

  it('evaluates PR review gates with checkResults pass/fail/skip and license status', () => {
    const baseRepo: RepoSnapshot = {
      ...DEMO_REPOS[0],
      license: 'MIT',
      licenseFile: 'LICENSE',
      checkResults: {
        'gate-ts': { status: 'pass', detail: 'npm run typecheck passed', durationMs: 420 },
        'gate-rust': { status: 'fail', detail: 'cargo test failed (exit 101)', durationMs: 850 }
      }
    };

    const cleanDiff = parseUnifiedDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ a/src/a.ts',
        '@@ -1,1 +1,2 @@',
        ' export const x = 1;',
        '+export const y = 2;'
      ].join('\n')
    );
    const secretReport = analyzeSecretRisk(cleanDiff);
    const prReport = evaluatePrReview(baseRepo, baseRepo.commits[0], secretReport, {
      files: cleanDiff,
      baseRef: 'main',
      headRef: 'feat/test',
      secretDurationMs: 5
    });

    assert.equal(prReport.mergeable, false);
    assert.equal(prReport.riskLevel, 'BLOCKED');
    assert.equal(prReport.gates.find((g) => g.id === 'gate-ts')?.status, 'pass');
    assert.equal(prReport.gates.find((g) => g.id === 'gate-ts')?.durationMs, 420);
    assert.equal(prReport.gates.find((g) => g.id === 'gate-rust')?.status, 'fail');
    assert.equal(prReport.gates.find((g) => g.id === 'gate-oss')?.status, 'pass');

    const passingRepo: RepoSnapshot = {
      ...baseRepo,
      license: 'UNKNOWN',
      licenseFile: null,
      checkResults: {
        'gate-ts': { status: 'pass', detail: 'ok', durationMs: 100 },
        'gate-rust': { status: 'pass', detail: 'ok', durationMs: 200 }
      }
    };
    const passingReport = evaluatePrReview(passingRepo, passingRepo.commits[0], secretReport, {
      files: cleanDiff
    });
    assert.equal(passingReport.mergeable, true);
    assert.equal(passingReport.riskLevel, 'LOW');
    assert.equal(passingReport.gates.find((g) => g.id === 'gate-oss')?.status, 'warn');
  });

  it('executes and renders TUI output for all read and write actions including requestedRev', () => {
    const olderCommit = makeCommit({
      sha: '9999888877776666',
      subject: 'older commit',
      files: parseUnifiedDiff(
        [
          'diff --git a/old.ts b/old.ts',
          '--- a/old.ts',
          '+++ b/old.ts',
          '@@ -0,0 +1,1 @@',
          '+export const old = true;'
        ].join('\n')
      ),
      totalAdditions: 1
    });

    const repo: RepoSnapshot = {
      ...DEMO_REPOS[0],
      commits: [...DEMO_REPOS[0].commits, olderCommit],
      requestedRev: { rev: 'HEAD~7', sha: olderCommit.sha }
    };

    const inspectRes = executeHyperAction(repo, 'inspect_repo');
    assert.equal(inspectRes.mcpTool, 'hypergit_inspect_repo');
    assert.ok(inspectRes.tuiText.includes('HYPERGIT INSPECT'));

    const diffRes = executeHyperAction(repo, 'visual_diff', { rev: 'HEAD~7' });
    assert.equal((diffRes.data as { commit: CommitNode }).commit.sha, olderCommit.sha);
    assert.ok(diffRes.tuiText.includes('older commit'));

    const graphRes = executeHyperAction(repo, 'branch_graph', { limit: 2 });
    assert.equal((graphRes.data as { nodes: unknown[] }).nodes.length, 2);

    const stagePayload: StageActionResult = {
      ok: true,
      operation: 'stage',
      paths: ['src/app.ts'],
      stagedFiles: [{ path: 'src/app.ts', status: 'staged', additions: 3, deletions: 1 }],
      workingTree: [{ path: 'src/app.ts', status: 'staged', additions: 3, deletions: 1 }],
      message: 'Staged 1 path(s).'
    };
    const stageRes = executeHyperAction(repo, 'stage', {
      paths: ['src/app.ts'],
      writeResult: stagePayload
    });
    assert.equal(stageRes.mcpTool, 'hypergit_stage');
    assert.ok(stageRes.tuiText.includes('HYPERGIT STAGE :: OK'));

    const unstageRes = executeHyperAction(repo, 'unstage', {
      paths: ['src/app.ts'],
      writeResult: { ...stagePayload, operation: 'unstage', stagedFiles: [], message: 'Unstaged 1 path(s).' }
    });
    assert.equal(unstageRes.mcpTool, 'hypergit_unstage');
    assert.ok(unstageRes.tuiText.includes('HYPERGIT UNSTAGE :: OK'));

    // Pure commit action with a secret in stagedFiles must report blocked with redacted preview
    const fakeKey = ['AKIA', 'IOSFODNN7TESTKEY'].join('');
    const repoWithStagedSecret: RepoSnapshot = {
      ...repo,
      stagedFiles: parseUnifiedDiff(
        [
          'diff --git a/leak.ts b/leak.ts',
          '--- a/leak.ts',
          '+++ b/leak.ts',
          '@@ -0,0 +1,1 @@',
          `+export const k = "${fakeKey}";`
        ].join('\n')
      )
    };
    const blockedCommit = executeHyperAction(repoWithStagedSecret, 'commit', { message: 'add config' });
    const commitData = blockedCommit.data as CommitActionResult;
    assert.equal(commitData.committed, false);
    assert.equal(commitData.secretReport.passed, false);
    assert.ok(blockedCommit.tuiText.includes('HYPERGIT COMMIT :: BLOCKED'));
    assert.ok(!blockedCommit.tuiText.includes(fakeKey));

    const branchPayload: BranchActionResult = {
      ok: true,
      operation: 'create',
      branch: 'feat/agent-writes',
      headBranch: 'feat/agent-writes',
      headSha: repo.headSha,
      branches: repo.branches,
      message: 'Created and checked out branch "feat/agent-writes".'
    };
    const branchRes = executeHyperAction(repo, 'branch', {
      branchOperation: 'create',
      branchName: 'feat/agent-writes',
      writeResult: branchPayload
    });
    assert.equal(branchRes.mcpTool, 'hypergit_branch');
    assert.ok(renderTuiOutput('branch', repo, branchPayload).includes('HYPERGIT BRANCH (CREATE) :: OK'));
  });
});

describe('hypergit core engine', () => {
  it('computeGraphLanes assigns deterministic lanes and merge edges', () => {
    const commits: CommitNode[] = [
      makeCommit({
        sha: 'aaa1111',
        parents: ['bbb2222', 'ccc3333'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        subject: 'Merge feature into main',
        refs: ['HEAD -> main'],
        signed: true
      }),
      makeCommit({
        sha: 'bbb2222',
        parents: ['ddd4444'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        relativeTime: '2m ago',
        subject: 'Main branch commit',
        signed: true
      }),
      makeCommit({
        sha: 'ccc3333',
        parents: ['ddd4444'],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        relativeTime: '3m ago',
        subject: 'Feature branch commit',
        refs: ['feat/test'],
        signed: true
      }),
      makeCommit({
        sha: 'ddd4444',
        parents: [],
        author: 'Hyper Dev',
        authorHandle: '@hyperdev',
        relativeTime: '4m ago',
        subject: 'Initial commit',
        signed: true
      })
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

  it('resolves adaptive sync action (Publish, Pull, Push, Fetch) and renders remote sync actions', () => {
    const unpublished = resolveAdaptiveSyncAction({ name: 'feat/new', sha: '1111111', isHead: true });
    assert.equal(unpublished.operation, 'push');
    assert.equal(unpublished.label, 'Publish branch');
    assert.equal(unpublished.setUpstream, true);

    const behind = resolveAdaptiveSyncAction({
      name: 'main',
      sha: '1111111',
      isHead: true,
      upstream: 'origin/main',
      ahead: 1,
      behind: 3
    });
    assert.equal(behind.operation, 'pull');
    assert.equal(behind.label, 'Pull (3)');

    const ahead = resolveAdaptiveSyncAction({
      name: 'main',
      sha: '1111111',
      isHead: true,
      upstream: 'origin/main',
      ahead: 2,
      behind: 0
    });
    assert.equal(ahead.operation, 'push');
    assert.equal(ahead.label, 'Push (2)');

    const even = resolveAdaptiveSyncAction({
      name: 'main',
      sha: '1111111',
      isHead: true,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0
    });
    assert.equal(even.operation, 'fetch');
    assert.equal(even.label, 'Fetch');

    const repo = DEMO_REPOS[0];
    const fetchFallback = executeHyperAction(repo, 'fetch', { remote: 'origin', prune: true });
    assert.equal(fetchFallback.mcpTool, 'hypergit_fetch');
    assert.match(fetchFallback.cliCommand, /^hypergit fetch --prune origin --json$/);
    assert.ok(fetchFallback.tuiText.includes('HYPERGIT FETCH :: REJECTED'));

    const pullFallback = executeHyperAction(repo, 'pull');
    assert.equal(pullFallback.mcpTool, 'hypergit_pull');
    assert.match(pullFallback.cliCommand, /--ff-only/);

    const pushFallback = executeHyperAction(repo, 'push', { setUpstream: true, branch: 'feat/x' });
    assert.equal(pushFallback.mcpTool, 'hypergit_push');
    assert.match(pushFallback.cliCommand, /--set-upstream/);
  });
});
