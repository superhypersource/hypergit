import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyDemoSecretRemediation,
  buildMcpToolCallRequest,
  DEMO_REPOS,
  isDemoRepo
} from './demoRepo.js';
import {
  analyzeSecretRisk,
  computeGraphLanes,
  detectLanguage,
  evaluatePrReview,
  executeHyperAction,
  parseUnifiedDiff,
  renderTuiOutput,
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

    assert.deepEqual(
      review.gates.map((g) => g.id),
      ['gate-secret', 'gate-oss']
    );
    assert.equal(review.filesChanged, headCommit.files.length);

    const inspectResult = executeHyperAction(repo, 'inspect_repo');
    assert.equal(inspectResult.action, 'inspect_repo');
    assert.equal(inspectResult.mcpTool, 'hypergit_inspect_repo');
    assert.ok(inspectResult.tuiText.length > 0);
  });

  it('classifies demo vs live repositories with backward compatibility for legacy payloads', () => {
    assert.equal(DEMO_REPOS[0].source, 'demo');
    assert.equal(DEMO_REPOS[1].source, 'demo');
    assert.equal(isDemoRepo(DEMO_REPOS[0]), true);
    assert.equal(isDemoRepo(DEMO_REPOS[1]), true);

    assert.equal(isDemoRepo({ id: 'gh:superhypersource/hypergit', source: 'github' }), false);
    assert.equal(isDemoRepo({ id: 'local:my-repo', source: 'local' }), false);
    assert.equal(isDemoRepo({ id: 'bridge:local/my-repo', source: 'bridge' }), false);
    // CLI repo named "hypergit" must be treated as live because source is explicitly 'cli'
    assert.equal(isDemoRepo({ id: 'hypergit', source: 'cli' }), false);

    // Backward compatibility: missing source defaults to live unless ID matches a built-in demo fixture
    assert.equal(isDemoRepo({ id: 'bridge:local/legacy' }), false);
    assert.equal(isDemoRepo({ id: 'gh:org/repo' }), false);
    assert.equal(isDemoRepo({ id: 'local:folder' }), false);
    assert.equal(isDemoRepo({ id: 'unknown-repo' }), false);
    assert.equal(isDemoRepo({ id: 'hypergit' }), true);
    assert.equal(isDemoRepo({ id: 'rea-agent-bus' }), true);
  });

  it('builds MCP JSON-RPC requests with demo: true only for demo repositories', () => {
    const sha = '9a4f8c21e0d7b1a44f6e2b91c8d7a3e01f2b88c1';

    const demoInspect = buildMcpToolCallRequest(DEMO_REPOS[0], 'inspect_repo', 'hypergit_inspect_repo', sha);
    assert.deepEqual(demoInspect.params.arguments, { demo: true });

    const demoDiff = buildMcpToolCallRequest(DEMO_REPOS[0], 'visual_diff', 'hypergit_visual_diff', sha);
    assert.deepEqual(demoDiff.params.arguments, { rev: '9a4f8c2', demo: true });

    const liveSources: Array<Pick<RepoSnapshot, 'id' | 'source'>> = [
      { id: 'gh:superhypersource/hypergit', source: 'github' },
      { id: 'local:my-app', source: 'local' },
      { id: 'bridge:local/my-app', source: 'bridge' },
      { id: 'hypergit', source: 'cli' },
      { id: 'bridge:local/legacy-no-source' }
    ];

    for (const liveRepo of liveSources) {
      const inspectReq = buildMcpToolCallRequest(liveRepo, 'inspect_repo', 'hypergit_inspect_repo', sha);
      assert.deepEqual(inspectReq.params.arguments, {});
      assert.equal('demo' in inspectReq.params.arguments, false);

      const diffReq = buildMcpToolCallRequest(liveRepo, 'visual_diff', 'hypergit_visual_diff', sha);
      assert.deepEqual(diffReq.params.arguments, { rev: '9a4f8c2' });
      assert.equal('demo' in diffReq.params.arguments, false);

      const secretReq = buildMcpToolCallRequest(liveRepo, 'secret_check', 'hypergit_secret_check', sha);
      assert.deepEqual(secretReq.params.arguments, { rev: '9a4f8c2' });
      assert.equal('demo' in secretReq.params.arguments, false);
    }
  });

  it('gates DEV_RELAY_TOKEN secret remediation strictly to demo repositories', () => {
    const demoRepo = DEMO_REPOS[0];
    const demoCommit = demoRepo.commits[0];

    const unremediated = applyDemoSecretRemediation(demoRepo, demoCommit, false);
    assert.equal(analyzeSecretRisk(unremediated.files).passed, false);

    const remediatedDemo = applyDemoSecretRemediation(demoRepo, demoCommit, true);
    assert.equal(analyzeSecretRisk(remediatedDemo.files).passed, true);

    const liveRepo: RepoSnapshot = {
      ...demoRepo,
      id: 'gh:org/live-repo',
      source: 'github'
    };
    const liveResult = applyDemoSecretRemediation(liveRepo, demoCommit, true);
    assert.equal(liveResult, demoCommit);
    assert.equal(analyzeSecretRisk(liveResult.files).passed, false);
  });

  it('omits unexecuted optional build gates in evaluatePrReview and includes executed ones', () => {
    const cleanDiff = parseUnifiedDiff(
      [
        'diff --git a/app.py b/app.py',
        '--- a/app.py',
        '+++ b/app.py',
        '@@ -1,1 +1,2 @@',
        ' print("hi")',
        '+print("live")'
      ].join('\n')
    );
    const secretReport = analyzeSecretRisk(cleanDiff);

    const liveNoChecks: RepoSnapshot = {
      ...DEMO_REPOS[0],
      id: 'gh:org/python-app',
      source: 'github',
      license: 'MIT',
      checkResults: undefined
    };
    const noChecksReport = evaluatePrReview(liveNoChecks, liveNoChecks.commits[0], secretReport, {
      files: cleanDiff
    });
    assert.deepEqual(
      noChecksReport.gates.map((g) => g.id),
      ['gate-secret', 'gate-oss']
    );
    assert.equal(noChecksReport.mergeable, true);

    const tsOnlyRepo: RepoSnapshot = {
      ...liveNoChecks,
      source: 'cli',
      checkResults: {
        'gate-ts': { status: 'pass', detail: 'npm run typecheck passed', durationMs: 120 }
      }
    };
    const tsOnlyReport = evaluatePrReview(tsOnlyRepo, tsOnlyRepo.commits[0], secretReport, {
      files: cleanDiff
    });
    assert.deepEqual(
      tsOnlyReport.gates.map((g) => g.id),
      ['gate-secret', 'gate-ts', 'gate-oss']
    );
    assert.equal(tsOnlyReport.gates[1].status, 'pass');

    const rustOnlyRepo: RepoSnapshot = {
      ...liveNoChecks,
      source: 'cli',
      checkResults: {
        'gate-rust': { status: 'fail', detail: 'cargo test failed', durationMs: 300 }
      }
    };
    const rustOnlyReport = evaluatePrReview(rustOnlyRepo, rustOnlyRepo.commits[0], secretReport, {
      files: cleanDiff
    });
    assert.deepEqual(
      rustOnlyReport.gates.map((g) => g.id),
      ['gate-secret', 'gate-rust', 'gate-oss']
    );
    assert.equal(rustOnlyReport.mergeable, false);
  });
});
