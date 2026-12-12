import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEMO_REPOS } from './demoRepo.js';
import {
  buildMcpToolCallPayload,
  createDefaultRepoViewState,
  isDemoRepository,
  parseWorkbenchSearch,
  serializeWorkbenchSearch
} from './workbenchState.js';

describe('workbenchState URL sync, per-repo store, and MCP payload builder', () => {
  it('parses and serializes all 7 workbench URL parameters cleanly with defaults omitted', () => {
    const defaultParsed = parseWorkbenchSearch('', DEMO_REPOS);
    assert.equal(defaultParsed.repoId, DEMO_REPOS[0].id);
    assert.equal(defaultParsed.view, 'workbench');
    assert.equal(defaultParsed.tuiMode, false);
    assert.equal(defaultParsed.selectedSha, DEMO_REPOS[0].commits[0].sha);
    assert.equal(defaultParsed.selectedFile, null);
    assert.equal(defaultParsed.diffMode, 'split');
    assert.equal(defaultParsed.mcpAction, 'inspect_repo');
    assert.equal(serializeWorkbenchSearch(defaultParsed, DEMO_REPOS), '');

    const secondRepo = DEMO_REPOS[1];
    const secondCommit = secondRepo.commits[1] ?? secondRepo.commits[0];
    const customState = {
      repoId: secondRepo.id,
      view: 'pr' as const,
      tuiMode: true,
      selectedSha: secondCommit.sha,
      selectedFile: 'src/core/engine.ts',
      diffMode: 'unified' as const,
      mcpAction: 'secret_check' as const
    };

    const encoded = serializeWorkbenchSearch(customState, DEMO_REPOS);
    assert.ok(encoded.startsWith('?'));
    const roundTripped = parseWorkbenchSearch(encoded, DEMO_REPOS);
    assert.deepEqual(roundTripped, customState);
  });

  it('falls back safely on unknown query values and resolves short SHA prefixes', () => {
    const repo0 = DEMO_REPOS[0];
    const targetCommit = repo0.commits[1] ?? repo0.commits[0];
    const parsed = parseWorkbenchSearch(
      `?repo=nonexistent&view=bogus&tui=0&sha=${targetCommit.shortSha}&diff=sideways&mcp=unknown`,
      DEMO_REPOS
    );
    assert.equal(parsed.repoId, repo0.id);
    assert.equal(parsed.view, 'workbench');
    assert.equal(parsed.tuiMode, false);
    assert.equal(parsed.selectedSha, targetCommit.sha);
    assert.equal(parsed.diffMode, 'split');
    assert.equal(parsed.mcpAction, 'inspect_repo');
  });

  it('creates isolated per-repository default view states without sharing comment arrays', () => {
    const stateA = createDefaultRepoViewState(DEMO_REPOS[0]);
    const stateB = createDefaultRepoViewState(DEMO_REPOS[1]);

    stateA.pr.comments.unshift({
      id: 'user-1',
      author: 'reviewer',
      role: 'human',
      file: 'foo.ts',
      line: 1,
      severity: 'note',
      body: 'Only in repo A',
      timestamp: 'just now'
    });
    stateA.pr.decision = 'approved';

    assert.equal(stateB.pr.decision, 'pending');
    assert.ok(!stateB.pr.comments.some((c) => c.id === 'user-1'));
    assert.ok(!DEMO_REPOS[0].pr.comments.some((c) => c.id === 'user-1'));
  });

  it('emits demo: true only for built-in demo repositories and omits it for gh:, local:, and bridge: repos', () => {
    const demoRepo = DEMO_REPOS[0];
    const sampleSha = '111222333444';
    assert.equal(isDemoRepository(demoRepo), true);

    const demoInspect = buildMcpToolCallPayload(demoRepo, 'inspect_repo', sampleSha, 'hypergit_inspect_repo');
    assert.deepEqual(demoInspect.params.arguments, { demo: true });

    const demoDiff = buildMcpToolCallPayload(demoRepo, 'visual_diff', sampleSha, 'hypergit_visual_diff');
    assert.deepEqual(demoDiff.params.arguments, { rev: '1112223', demo: true });

    for (const liveId of ['gh:superhypersource/hypergit', 'local:my-repo', 'bridge:local/my-repo']) {
      assert.equal(isDemoRepository({ id: liveId }), false);

      const liveInspect = buildMcpToolCallPayload({ id: liveId }, 'inspect_repo', sampleSha, 'hypergit_inspect_repo');
      assert.equal('demo' in liveInspect.params.arguments, false);
      assert.deepEqual(liveInspect.params.arguments, {});

      const liveSecret = buildMcpToolCallPayload({ id: liveId }, 'secret_check', sampleSha, 'hypergit_secret_check');
      assert.equal('demo' in liveSecret.params.arguments, false);
      assert.deepEqual(liveSecret.params.arguments, { rev: '1112223' });
    }
  });
});
