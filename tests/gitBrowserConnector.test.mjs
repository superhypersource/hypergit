import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearGitHubConnectorCache,
  connectGitHubOrg,
  connectGitHubRepo,
  fetchGitHubCommitDetail,
} from '../dist-cli/src/core/gitBrowserConnector.js';

function makeCommits(repoName, count = 14) {
  return Array.from({ length: count }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const sha = `${repoName
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 6)
      .padEnd(6, 'a')}${num.repeat(17)}`.slice(0, 40);
    const parentSha =
      idx + 1 < count
        ? `${repoName
            .replace(/[^a-z0-9]/gi, '')
            .slice(0, 6)
            .padEnd(6, 'a')}${String(idx + 2)
            .padStart(2, '0')
            .repeat(17)}`.slice(0, 40)
        : null;
    return {
      sha,
      parents: parentSha ? [{ sha: parentSha }] : [],
      commit: {
        message: `feat(${repoName}): commit #${idx + 1}\n\nDetailed commit body ${idx + 1}`,
        author: {
          name: 'Hyper Dev',
          email: 'dev@superhypersource.org',
          date: new Date(Date.now() - idx * 3600_000).toISOString(),
        },
        verification: { verified: idx === 0 },
      },
      author: { login: 'hyperdev' },
    };
  });
}

function createMockGitHubFetch({ repos, failCommitShas = new Set(), delayMs = 0 }) {
  const requests = [];
  const commitsByRepo = new Map();
  for (const r of repos) {
    commitsByRepo.set(r.full_name.toLowerCase(), makeCommits(r.name, 14));
  }

  const mockFetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    requests.push(url);
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const okJson = (payload) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    // Org repo list
    const orgMatch = /^https:\/\/api\.github\.com\/users\/([^/]+)\/repos\?/.exec(url);
    if (orgMatch) {
      return okJson(repos);
    }

    // Repo endpoints
    const repoMatch = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?]+)(\/.*)?$/.exec(url);
    if (repoMatch) {
      const fullNameKey =
        `${decodeURIComponent(repoMatch[1])}/${decodeURIComponent(repoMatch[2])}`.toLowerCase();
      const rest = repoMatch[3] || '';
      const repoMeta = repos.find((r) => r.full_name.toLowerCase() === fullNameKey) ?? {
        name: decodeURIComponent(repoMatch[2]),
        full_name: `${decodeURIComponent(repoMatch[1])}/${decodeURIComponent(repoMatch[2])}`,
        default_branch: 'main',
        license: { spdx_id: 'AGPL-3.0-or-later' },
        owner: { login: decodeURIComponent(repoMatch[1]) },
      };
      const repoCommits = commitsByRepo.get(fullNameKey) ?? makeCommits(repoMeta.name, 14);
      commitsByRepo.set(fullNameKey, repoCommits);

      if (rest === '') {
        return okJson(repoMeta);
      }
      if (rest.startsWith('/branches')) {
        return okJson([
          { name: repoMeta.default_branch || 'main', commit: { sha: repoCommits[0].sha } },
        ]);
      }
      if (rest.startsWith('/commits?')) {
        return okJson(repoCommits);
      }
      if (rest.startsWith('/pulls')) {
        return okJson([]);
      }
      const commitDetailMatch = /^\/commits\/([^/?]+)$/.exec(rest);
      if (commitDetailMatch) {
        const sha = decodeURIComponent(commitDetailMatch[1]);
        if (failCommitShas.has(sha)) {
          return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        const item = repoCommits.find((c) => c.sha === sha) ?? repoCommits[0];
        return okJson({
          ...item,
          files: [
            {
              filename: `src/${repoMeta.name}-${sha.slice(0, 7)}.ts`,
              status: 'modified',
              additions: 3,
              deletions: 1,
              patch:
                '@@ -1,2 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n+const d = 5;',
            },
          ],
        });
      }
    }

    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };

  return { mockFetch, requests, commitsByRepo };
}

const ORG_REPOS = [
  {
    name: 'hypergit',
    full_name: 'superhypersource/hypergit',
    default_branch: 'main',
    license: { spdx_id: 'AGPL-3.0-or-later' },
    owner: { login: 'superhypersource' },
  },
  {
    name: 'super-cli',
    full_name: 'superhypersource/super-cli',
    default_branch: 'main',
    license: { spdx_id: 'MIT' },
    owner: { login: 'superhypersource' },
  },
  {
    name: 'repostitch',
    full_name: 'superhypersource/repostitch',
    default_branch: 'main',
    license: { spdx_id: 'Apache-2.0' },
    owner: { login: 'superhypersource' },
  },
  {
    name: 'devstack-box',
    full_name: 'superhypersource/devstack-box',
    default_branch: 'main',
    license: { spdx_id: 'MIT' },
    owner: { login: 'superhypersource' },
  },
  {
    name: '.github',
    full_name: 'superhypersource/.github',
    default_branch: 'main',
    license: { spdx_id: 'CC-BY-SA-4.0' },
    owner: { login: 'superhypersource' },
  },
];

test('connectGitHubOrg issues exactly 6 requests for a 5-repo org and lazy-loads the rest', async () => {
  clearGitHubConnectorCache();
  const originalFetch = globalThis.fetch;
  const { mockFetch, requests } = createMockGitHubFetch({ repos: ORG_REPOS });
  globalThis.fetch = mockFetch;

  try {
    const snapshots = await connectGitHubOrg('https://github.com/superhypersource');

    // Before: 51 requests (1 org + 5 * 10). After: 6 requests (1 org + 4 repo + 1 HEAD commit).
    assert.equal(
      requests.length,
      6,
      `Expected 6 requests for org connect, got ${requests.length}: ${requests.join(', ')}`,
    );
    assert.equal(snapshots.length, 5);

    const [primary, ...others] = snapshots;
    assert.equal(primary.fullName, 'superhypersource/hypergit');
    assert.equal(primary.hydrated, true);
    assert.equal(primary.commits.length, 14);
    assert.equal(primary.commits[0].detailsLoaded, true);
    assert.equal(primary.commits[0].files.length, 1);
    assert.equal(primary.commits[0].totalAdditions, 3);
    assert.equal(primary.commits[0].totalDeletions, 1);

    // Commits 2..14 should remain unloaded until selected
    for (let i = 1; i < primary.commits.length; i++) {
      assert.equal(primary.commits[i].detailsLoaded, false);
      assert.equal(primary.commits[i].files.length, 0);
      assert.equal(primary.commits[i].totalAdditions, 0);
      assert.equal(primary.commits[i].totalDeletions, 0);
    }

    // Remaining 4 org repos should be lightweight unloaded entries
    for (const unloaded of others) {
      assert.equal(unloaded.hydrated, false);
      assert.equal(unloaded.commits.length, 0);
      assert.equal(unloaded.branches.length, 0);
    }

    // Hydrating the second org repo issues 5 requests on first selection and 0 on re-selection
    const beforeSecondRepo = requests.length;
    const secondHydrated = await connectGitHubRepo(others[0].fullName);
    assert.equal(
      requests.length - beforeSecondRepo,
      5,
      'Expected 5 requests to hydrate second org repo',
    );
    assert.equal(secondHydrated.hydrated, true);
    assert.equal(secondHydrated.commits.length, 14);
    assert.equal(secondHydrated.commits[0].detailsLoaded, true);

    const beforeReselectSecondRepo = requests.length;
    const secondCached = await connectGitHubRepo(others[0].fullName);
    assert.equal(
      requests.length - beforeReselectSecondRepo,
      0,
      'Expected 0 requests when re-selecting cached repo',
    );
    assert.equal(secondCached, secondHydrated);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('connectGitHubRepo issues exactly 5 requests and caches subsequent calls + deduplicates in-flight', async () => {
  clearGitHubConnectorCache();
  const originalFetch = globalThis.fetch;
  const { mockFetch, requests } = createMockGitHubFetch({ repos: ORG_REPOS, delayMs: 10 });
  globalThis.fetch = mockFetch;

  try {
    // Concurrent requests for the same repo deduplicate into 5 requests total
    const [a, b] = await Promise.all([
      connectGitHubRepo('vitejs/vite'),
      connectGitHubRepo('vitejs/vite'),
    ]);
    assert.equal(
      requests.length,
      5,
      `Expected 5 requests for single repo connect, got ${requests.length}`,
    );
    assert.equal(a, b);
    assert.equal(a.hydrated, true);
    assert.equal(a.commits[0].detailsLoaded, true);
    assert.equal(a.commits[1].detailsLoaded, false);

    // Re-selecting HEAD commit detail uses the cache populated during connectGitHubRepo (0 requests)
    const beforeHeadDetail = requests.length;
    const headDetail = await fetchGitHubCommitDetail('vitejs/vite', a.commits[0].sha);
    assert.equal(requests.length - beforeHeadDetail, 0);
    assert.equal(headDetail.files.length, 1);

    // Re-calling connectGitHubRepo issues 0 requests
    const beforeCachedRepo = requests.length;
    await connectGitHubRepo('https://github.com/vitejs/vite');
    assert.equal(requests.length - beforeCachedRepo, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchGitHubCommitDetail loads non-HEAD commits (2..14) in 1 request, caches, deduplicates, and recovers after error', async () => {
  clearGitHubConnectorCache();
  const originalFetch = globalThis.fetch;
  const failCommitShas = new Set();
  const { mockFetch, requests } = createMockGitHubFetch({
    repos: ORG_REPOS,
    failCommitShas,
    delayMs: 5,
  });
  globalThis.fetch = mockFetch;

  try {
    const repo = await connectGitHubRepo('superhypersource/hypergit');
    assert.equal(requests.length, 5);

    // Inspect commit #14 (last commit in the 14-commit list)
    const oldest = repo.commits[13];
    assert.equal(oldest.detailsLoaded, false);

    const beforeOldest = requests.length;
    const [detail1, detail2] = await Promise.all([
      fetchGitHubCommitDetail(repo.fullName, oldest.sha),
      fetchGitHubCommitDetail(repo.fullName, oldest.sha),
    ]);
    assert.equal(
      requests.length - beforeOldest,
      1,
      'Expected 1 deduplicated request for commit #14',
    );
    assert.equal(detail1, detail2);
    assert.equal(detail1.files.length, 1);
    assert.equal(detail1.files[0].language, 'typescript');
    assert.equal(detail1.files[0].hunks.length, 1);
    assert.equal(detail1.totalAdditions, 3);
    assert.equal(detail1.totalDeletions, 1);

    // Re-selecting commit #14 issues 0 requests
    const beforeCachedCommit = requests.length;
    const cached = await fetchGitHubCommitDetail(repo.fullName, oldest.sha);
    assert.equal(requests.length - beforeCachedCommit, 0);
    assert.equal(cached, detail1);

    // Transient 403 error on commit #2 does not poison cache and can be retried
    const secondCommit = repo.commits[1];
    failCommitShas.add(secondCommit.sha);
    await assert.rejects(
      () => fetchGitHubCommitDetail(repo.fullName, secondCommit.sha),
      /rate limit/i,
    );

    failCommitShas.delete(secondCommit.sha);
    const beforeRetry = requests.length;
    const retried = await fetchGitHubCommitDetail(repo.fullName, secondCommit.sha);
    assert.equal(requests.length - beforeRetry, 1);
    assert.equal(retried.files.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
