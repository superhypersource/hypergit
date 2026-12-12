import { performance } from 'node:perf_hooks';
import { connectLocalGitFiles } from '../dist-cli/src/core/gitBrowserConnector.js';
import { buildLargeUnchangedTreeFixture } from './helpers/gitFixture.mjs';

const UNCHANGED_DIRS = 300;
const FILES_PER_DIR = 4;
const COMMIT_COUNT = 7; // 6 newest commits all have parents; root commit is #7
const ITERATIONS = 5;

const repo = buildLargeUnchangedTreeFixture({
  unchangedDirCount: UNCHANGED_DIRS,
  filesPerDir: FILES_PER_DIR,
  commitCount: COMMIT_COUNT,
});

let lastStats;
let lastSnapshot;
const durationsMs = [];

for (let i = 0; i < ITERATIONS; i++) {
  const { entries, stats } = repo.toLocalEntries();
  const start = performance.now();
  const snapshot = await connectLocalGitFiles(entries, 'bench-repo');
  const elapsed = performance.now() - start;
  durationsMs.push(elapsed);
  lastStats = stats;
  lastSnapshot = snapshot;
}

const avgMs = durationsMs.reduce((a, b) => a + b, 0) / durationsMs.length;
const minMs = Math.min(...durationsMs);

console.log(
  JSON.stringify(
    {
      fixture: {
        unchangedDirs: UNCHANGED_DIRS,
        filesPerDir: FILES_PER_DIR,
        commitCount: COMMIT_COUNT,
        totalGitFiles: repo.files.size,
      },
      iterations: ITERATIONS,
      totalReadBytesCalls: lastStats.totalReadBytesCalls,
      objectReadBytesCalls: lastStats.objectReadBytesCalls,
      avgWallClockMs: Number(avgMs.toFixed(2)),
      minWallClockMs: Number(minMs.toFixed(2)),
      commitsReturned: lastSnapshot.commits.length,
      newestCommitChangedFiles:
        lastSnapshot.commits[0]?.files.map((f) => `${f.status}:${f.path}`) ?? [],
    },
    null,
    2,
  ),
);
