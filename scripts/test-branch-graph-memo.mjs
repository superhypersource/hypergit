import { spawn } from 'node:child_process';
import { createServer } from 'vite';

const isBaseline = process.argv.includes('--baseline');
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>BranchGraph Memo Test</title></head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__harness.tsx"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { BranchGraph } from '/src/components/BranchGraph.tsx';
import { App } from '/src/App.tsx';
import { DEMO_REPOS } from '/src/core/demoRepo.ts';
import type { BranchRef, CommitNode, DiffFile } from '/src/core/types.ts';

declare global {
  interface Window {
    __branchGraphSpy: {
      computeGraphLanes: number;
      analyzeSecretRisk: number;
    };
  }
}

function makeSyntheticToken(seed: number): string {
  // Dynamically assembled synthetic high-entropy token for testing secret detection
  const prefix = ['gh', 'p_'].join('');
  const alphabet = 'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz0123456789';
  let body = '';
  for (let i = 0; i < 36; i++) {
    body += alphabet[(seed * 17 + i * 13) % alphabet.length];
  }
  return prefix + body;
}

function buildSyntheticRepo(commitCount: number, filesPerCommit: number, linesPerFile: number, salt = 0): {
  commits: CommitNode[];
  branches: BranchRef[];
  headSha: string;
  expectedSecretCommits: number;
} {
  const commits: CommitNode[] = [];
  let expectedSecretCommits = 0;

  for (let i = 0; i < commitCount; i++) {
    const sha = ('a' + salt.toString(16) + i.toString(16).padStart(38, '0')).slice(0, 40);
    const parentSha =
      i + 1 < commitCount
        ? ('a' + salt.toString(16) + (i + 1).toString(16).padStart(38, '0')).slice(0, 40)
        : null;
    const hasSecret = i === 1 || i === 5;
    if (hasSecret) expectedSecretCommits += 1;

    const files: DiffFile[] = [];
    for (let f = 0; f < filesPerCommit; f++) {
      const lines = [];
      for (let l = 0; l < linesPerFile; l++) {
        const isSecretLine = hasSecret && f === 0 && l === 3;
        lines.push({
          type: l % 4 === 0 ? ('context' as const) : ('add' as const),
          oldLine: l % 4 === 0 ? l + 1 : null,
          newLine: l + 1,
          content: isSecretLine
            ? \`const relayAuth = "\${makeSyntheticToken(i + salt)}";\`
            : \`export const metric_\${i}_\${f}_\${l} = computeDelta(\${i}, \${l});\`
        });
      }
      files.push({
        path: \`src/module_\${f}/handler_\${i}.ts\`,
        status: 'modified',
        language: 'typescript',
        additions: linesPerFile,
        deletions: 2,
        hunks: [
          {
            header: \`@@ -1,2 +1,\${linesPerFile} @@\`,
            oldStart: 1,
            oldCount: 2,
            newStart: 1,
            newCount: linesPerFile,
            lines
          }
        ]
      });
    }

    commits.push({
      sha,
      shortSha: sha.slice(0, 7),
      parents: parentSha ? [parentSha] : [],
      author: 'Benchmark Bot',
      authorHandle: '@bench',
      timestamp: '2026-01-01T00:00:00Z',
      relativeTime: \`\${i + 1}m ago\`,
      subject: \`feat(core): synthetic commit #\${i}\`,
      refs: i === 0 ? ['HEAD -> main'] : [],
      signed: true,
      files,
      totalAdditions: filesPerCommit * linesPerFile,
      totalDeletions: filesPerCommit * 2
    });
  }

  const branches: BranchRef[] = [
    { name: 'main', sha: commits[0].sha, isHead: true, laneColorIndex: 0 },
    { name: 'feature/perf', sha: commits[Math.min(3, commits.length - 1)].sha, ahead: 3, laneColorIndex: 1 }
  ];

  return { commits, branches, headSha: commits[0].sha, expectedSecretCommits };
}

function resetSpy() {
  window.__branchGraphSpy.computeGraphLanes = 0;
  window.__branchGraphSpy.analyzeSecretRisk = 0;
}

function snapshotSpy() {
  return {
    computeGraphLanes: window.__branchGraphSpy.computeGraphLanes,
    analyzeSecretRisk: window.__branchGraphSpy.analyzeSecretRisk
  };
}

async function runTests() {
  const container = document.getElementById('root')!;
  const results: Record<string, unknown> = {};
  const errors: string[] = [];

  try {
    // =========================================================================
    // Suite 1: Synthetic large-diff repo rendered directly in BranchGraph
    // =========================================================================
    const synthA = buildSyntheticRepo(40, 3, 40, 1);
    const synthB = buildSyntheticRepo(40, 3, 40, 2);

    let setHarnessSelectedSha!: React.Dispatch<React.SetStateAction<string>>;
    let setHarnessCommits!: React.Dispatch<React.SetStateAction<CommitNode[]>>;
    let setHarnessUnrelated!: React.Dispatch<React.SetStateAction<number>>;

    function SyntheticHarness() {
      const [commits, setCommits] = useState(synthA.commits);
      const [selectedSha, setSelectedSha] = useState(synthA.commits[0].sha);
      const [unrelated, setUnrelated] = useState(0);
      setHarnessCommits = setCommits;
      setHarnessSelectedSha = setSelectedSha;
      setHarnessUnrelated = setUnrelated;

      const onSelectCommit = useCallback((sha: string) => {
        setSelectedSha(sha);
      }, []);
      const onRunCliGraph = useCallback(() => {}, []);

      return (
        <div data-unrelated={unrelated}>
          <BranchGraph
            commits={commits}
            branches={synthA.branches}
            headSha={synthA.headSha}
            selectedSha={selectedSha}
            onSelectCommit={onSelectCommit}
            onRunCliGraph={onRunCliGraph}
          />
        </div>
      );
    }

    const root1 = createRoot(container);
    resetSpy();
    const tMountStart = performance.now();
    flushSync(() => {
      root1.render(<SyntheticHarness />);
    });
    const mountMs = performance.now() - tMountStart;
    const mountCalls = snapshotSpy();
    const initialSecretBadges = container.querySelectorAll('.hg-badge-count.alert').length;

    // 10 unrelated parent state toggles
    resetSpy();
    const tUnrelatedStart = performance.now();
    for (let i = 1; i <= 10; i++) {
      flushSync(() => {
        setHarnessUnrelated(i);
      });
    }
    const unrelatedMs = performance.now() - tUnrelatedStart;
    const unrelatedCalls = snapshotSpy();

    // 10 selectedSha changes
    resetSpy();
    const tSelectStart = performance.now();
    for (let i = 1; i <= 10; i++) {
      const targetSha = synthA.commits[i % synthA.commits.length].sha;
      flushSync(() => {
        setHarnessSelectedSha(targetSha);
      });
    }
    const selectMs = performance.now() - tSelectStart;
    const selectCalls = snapshotSpy();
    const afterSelectSelectedRows = container.querySelectorAll('.hg-graph-row.selected').length;
    const afterSelectSecretBadges = container.querySelectorAll('.hg-badge-count.alert').length;

    // Replace commits reference (repo switch)
    resetSpy();
    const tSwitchStart = performance.now();
    flushSync(() => {
      setHarnessCommits(synthB.commits);
    });
    const switchMs = performance.now() - tSwitchStart;
    const switchCalls = snapshotSpy();

    // Empty commits edge case
    resetSpy();
    flushSync(() => {
      setHarnessCommits([]);
    });
    const emptyCalls = snapshotSpy();
    const emptyLaneText = container.querySelector('.hg-lane-pill')?.textContent?.trim() ?? '';
    const emptyRowCount = container.querySelectorAll('.hg-graph-row').length;

    root1.unmount();

    results.synthetic = {
      commitCount: synthA.commits.length,
      expectedSecretCommits: synthA.expectedSecretCommits,
      initialSecretBadges,
      afterSelectSelectedRows,
      afterSelectSecretBadges,
      mount: { ms: Number(mountMs.toFixed(2)), ...mountCalls },
      unrelatedToggles10: { ms: Number(unrelatedMs.toFixed(2)), ...unrelatedCalls },
      selectedShaChanges10: { ms: Number(selectMs.toFixed(2)), ...selectCalls },
      commitsReplacement: { ms: Number(switchMs.toFixed(2)), ...switchCalls },
      emptyCommits: { laneText: emptyLaneText, rowCount: emptyRowCount, ...emptyCalls }
    };

    // =========================================================================
    // Suite 2: Real App component
    // =========================================================================
    const root2 = createRoot(container);
    resetSpy();
    const tAppMountStart = performance.now();
    flushSync(() => {
      root2.render(<App />);
    });
    const appMountMs = performance.now() - tAppMountStart;
    const appMountCalls = snapshotSpy();

    // Unrelated App toggles: diffMode ('d'), shortcuts ('?'), command palette ('/' + 'Escape')
    resetSpy();
    const tAppUnrelatedStart = performance.now();
    const dispatchKey = (key: string) => {
      flushSync(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    };
    for (let i = 0; i < 4; i++) dispatchKey('d');
    for (let i = 0; i < 4; i++) dispatchKey('?');
    dispatchKey('/');
    dispatchKey('Escape');
    const appUnrelatedMs = performance.now() - tAppUnrelatedStart;
    const appUnrelatedCalls = snapshotSpy();

    // selectedSha changes via j/k, row click, Enter/Space, and branch chip click
    resetSpy();
    const tAppSelectStart = performance.now();
    dispatchKey('j');
    dispatchKey('j');
    dispatchKey('k');
    const rows = container.querySelectorAll<HTMLElement>('.hg-graph-row');
    if (rows[2]) {
      flushSync(() => {
        rows[2].click();
      });
    }
    if (rows[3]) {
      flushSync(() => {
        rows[3].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
    }
    if (rows[1]) {
      flushSync(() => {
        rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      });
    }
    const branchChips = container.querySelectorAll<HTMLElement>('.hg-ref-chip');
    if (branchChips[1]) {
      flushSync(() => {
        branchChips[1].click();
      });
    }
    const appSelectMs = performance.now() - tAppSelectStart;
    const appSelectCalls = snapshotSpy();
    const activeBranchChips = container.querySelectorAll('.hg-ref-chip.active').length;
    const selectedRowsInApp = container.querySelectorAll('.hg-graph-row.selected').length;

    // Switch repository in App
    resetSpy();
    const selectEl = container.querySelector<HTMLSelectElement>('select[aria-label="Active repository"]');
    if (selectEl && DEMO_REPOS.length > 1) {
      flushSync(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
        setter.call(selectEl, DEMO_REPOS[1].id);
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    const appRepoSwitchCalls = snapshotSpy();

    root2.unmount();

    results.app = {
      demoRepo0Commits: DEMO_REPOS[0].commits.length,
      demoRepo1Commits: DEMO_REPOS[1]?.commits.length ?? 0,
      mount: { ms: Number(appMountMs.toFixed(2)), ...appMountCalls },
      unrelatedToggles10: { ms: Number(appUnrelatedMs.toFixed(2)), ...appUnrelatedCalls },
      selectedShaChanges7: { ms: Number(appSelectMs.toFixed(2)), ...appSelectCalls },
      activeBranchChips,
      selectedRowsInApp,
      repoSwitch: appRepoSwitchCalls
    };
  } catch (err) {
    errors.push(err instanceof Error ? err.stack || err.message : String(err));
  }

  await fetch('/__test_result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ results, errors })
  });
}

runTests();
`;

function branchGraphSpyPlugin() {
  const SPY_ID = '\0branch-graph-engine-spy';
  return {
    name: 'branch-graph-spy',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '/__harness.tsx') return source;
      if (
        importer &&
        importer.replace(/\\/g, '/').endsWith('/src/components/BranchGraph.tsx') &&
        source === '../core/engine'
      ) {
        return SPY_ID;
      }
      return null;
    },
    load(id) {
      if (id === '/__harness.tsx') return HARNESS_TSX;
      if (id === SPY_ID) {
        return `
          export * from '/src/core/engine.ts';
          import {
            computeGraphLanes as _computeGraphLanes,
            analyzeSecretRisk as _analyzeSecretRisk
          } from '/src/core/engine.ts';

          window.__branchGraphSpy = window.__branchGraphSpy || {
            computeGraphLanes: 0,
            analyzeSecretRisk: 0
          };

          export function computeGraphLanes(...args) {
            window.__branchGraphSpy.computeGraphLanes += 1;
            return _computeGraphLanes(...args);
          }

          export function analyzeSecretRisk(...args) {
            window.__branchGraphSpy.analyzeSecretRisk += 1;
            return _analyzeSecretRisk(...args);
          }
        `;
      }
      return null;
    },
  };
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed [${label}]: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

async function main() {
  let resolveResult;
  const resultPromise = new Promise((resolve) => {
    resolveResult = resolve;
  });

  const server = await createServer({
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'error',
    plugins: [
      branchGraphSpyPlugin(),
      {
        name: 'harness-middleware',
        configureServer(srv) {
          srv.middlewares.use('/__harness.html', async (req, res, next) => {
            try {
              const html = await srv.transformIndexHtml(
                req.originalUrl || '/__harness.html',
                HARNESS_HTML,
              );
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
            } catch (e) {
              next(e);
            }
          });
          srv.middlewares.use('/__test_result', (req, res) => {
            let body = '';
            req.on('data', (chunk) => {
              body += chunk;
            });
            req.on('end', () => {
              res.statusCode = 200;
              res.end('ok');
              resolveResult(JSON.parse(body));
            });
          });
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const url = `http://127.0.0.1:${address.port}/__harness.html`;

  let chromeStderr = '';
  const chrome = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--dump-dom',
      url,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  chrome.stderr.on('data', (chunk) => {
    chromeStderr += chunk.toString();
  });

  const timeout = setTimeout(() => {
    chrome.kill('SIGKILL');
    server.close();
    console.error('Timed out waiting for headless Chrome test harness.');
    if (chromeStderr) console.error('Chrome stderr:\n', chromeStderr);
    process.exit(1);
  }, 20000);

  const payload = await resultPromise;
  clearTimeout(timeout);
  chrome.kill('SIGTERM');
  await server.close();

  console.log(JSON.stringify(payload, null, 2));

  if (payload.errors && payload.errors.length > 0) {
    console.error('Harness runtime errors:', payload.errors);
    process.exit(1);
  }

  if (isBaseline) {
    console.log('\n[baseline mode] Skipping memoization assertions.');
    return;
  }

  const { synthetic, app } = payload.results;

  // Synthetic repo assertions
  assertEqual(
    synthetic.initialSecretBadges,
    synthetic.expectedSecretCommits,
    'synthetic initial secret badges',
  );
  assertEqual(synthetic.afterSelectSelectedRows, 1, 'synthetic selected row count');
  assertEqual(
    synthetic.afterSelectSecretBadges,
    synthetic.expectedSecretCommits,
    'synthetic secret badges after select',
  );
  assertEqual(synthetic.mount.computeGraphLanes, 1, 'synthetic mount computeGraphLanes');
  assertEqual(
    synthetic.mount.analyzeSecretRisk,
    synthetic.commitCount,
    'synthetic mount analyzeSecretRisk',
  );
  assertEqual(
    synthetic.unrelatedToggles10.computeGraphLanes,
    0,
    'synthetic unrelated computeGraphLanes',
  );
  assertEqual(
    synthetic.unrelatedToggles10.analyzeSecretRisk,
    0,
    'synthetic unrelated analyzeSecretRisk',
  );
  assertEqual(
    synthetic.selectedShaChanges10.computeGraphLanes,
    0,
    'synthetic selectedSha computeGraphLanes',
  );
  assertEqual(
    synthetic.selectedShaChanges10.analyzeSecretRisk,
    0,
    'synthetic selectedSha analyzeSecretRisk',
  );
  assertEqual(
    synthetic.commitsReplacement.computeGraphLanes,
    1,
    'synthetic commits replacement computeGraphLanes',
  );
  assertEqual(
    synthetic.commitsReplacement.analyzeSecretRisk,
    synthetic.commitCount,
    'synthetic commits replacement analyzeSecretRisk',
  );
  assertEqual(synthetic.emptyCommits.laneText, '2 lanes', 'empty commits maxLaneCount pill');
  assertEqual(synthetic.emptyCommits.rowCount, 0, 'empty commits row count');
  assertEqual(synthetic.emptyCommits.computeGraphLanes, 1, 'empty commits computeGraphLanes');
  assertEqual(synthetic.emptyCommits.analyzeSecretRisk, 0, 'empty commits analyzeSecretRisk');

  // Real App assertions
  assertEqual(app.mount.computeGraphLanes, 1, 'App mount computeGraphLanes');
  assertEqual(app.mount.analyzeSecretRisk, app.demoRepo0Commits, 'App mount analyzeSecretRisk');
  assertEqual(
    app.unrelatedToggles10.computeGraphLanes,
    0,
    'App unrelated toggles computeGraphLanes',
  );
  assertEqual(
    app.unrelatedToggles10.analyzeSecretRisk,
    0,
    'App unrelated toggles analyzeSecretRisk',
  );
  assertEqual(
    app.selectedShaChanges7.computeGraphLanes,
    0,
    'App selectedSha changes computeGraphLanes',
  );
  assertEqual(
    app.selectedShaChanges7.analyzeSecretRisk,
    0,
    'App selectedSha changes analyzeSecretRisk',
  );
  assertEqual(app.selectedRowsInApp, 1, 'App selected row count');
  assertEqual(app.activeBranchChips, 1, 'App active branch chip count');
  assertEqual(app.repoSwitch.computeGraphLanes, 1, 'App repo switch computeGraphLanes');
  assertEqual(
    app.repoSwitch.analyzeSecretRisk,
    app.demoRepo1Commits,
    'App repo switch analyzeSecretRisk',
  );

  console.log('\nAll BranchGraph memoization assertions passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
