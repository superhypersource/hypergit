import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { parseUnifiedDiff } from '../src/core/engine.js';
import type { BranchRef, CommitNode, RepoSnapshot, WorkingTreeEntry } from '../src/core/types.js';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 20 * 1024 * 1024;
const COMMIT_PATCH_MARKER = '\x1eHYPERGIT_COMMIT_PATCH\x1f';
const DEFAULT_CACHE_TTL_MS = 1500;
const DEFAULT_CACHE_MAX_ENTRIES = 16;

export interface LoadRepoSnapshotOptions {
  repoPath?: string;
  demo?: boolean;
}

export interface SnapshotLoaderOptions {
  ttlMs?: number;
  maxEntries?: number;
  loader?: (options: LoadRepoSnapshotOptions) => Promise<RepoSnapshot>;
}

export interface SnapshotLoader {
  load: (options: LoadRepoSnapshotOptions) => Promise<RepoSnapshot>;
  clear: () => void;
}

interface SnapshotCacheKey {
  repoRoot: string;
  key: string;
}

interface CacheEntry {
  repoRoot: string;
  snapshot: RepoSnapshot;
  expiresAt: number;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER
  });
  return stdout.trimEnd();
}

function splitBatchedCommitPatches(rawLogPatches: string): Map<string, string> {
  const patchBySha = new Map<string, string>();
  if (!rawLogPatches) {
    return patchBySha;
  }

  for (const chunk of rawLogPatches.split(COMMIT_PATCH_MARKER)) {
    if (!chunk) continue;
    const newlineIdx = chunk.indexOf('\n');
    const sha = (newlineIdx === -1 ? chunk : chunk.slice(0, newlineIdx)).trim();
    const patch = newlineIdx === -1 ? '' : chunk.slice(newlineIdx + 1).trimEnd();
    if (sha) {
      patchBySha.set(sha, patch);
    }
  }
  return patchBySha;
}

async function findGitLocations(startDir: string): Promise<{ repoRoot: string; gitDir: string } | null> {
  let currentDir: string;
  try {
    currentDir = await realpath(resolve(startDir));
  } catch {
    currentDir = resolve(startDir);
  }

  while (true) {
    const dotGitPath = join(currentDir, '.git');
    try {
      const dotGitStat = await stat(dotGitPath);
      if (dotGitStat.isDirectory()) {
        return { repoRoot: currentDir, gitDir: dotGitPath };
      }
      if (dotGitStat.isFile()) {
        const dotGitContent = await readFile(dotGitPath, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
        if (!match) {
          return null;
        }
        return { repoRoot: currentDir, gitDir: resolve(currentDir, match[1].trim()) };
      }
    } catch {
      // Keep walking upwards until a .git directory or file is found.
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

async function resolveCommonGitDir(gitDir: string): Promise<string> {
  try {
    const commondirRaw = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
    if (commondirRaw) {
      return resolve(gitDir, commondirRaw);
    }
  } catch {
    // Standard repositories do not have a commondir file.
  }
  return gitDir;
}

async function readPackedRef(commonGitDir: string, refName: string): Promise<string | null> {
  try {
    const packed = await readFile(join(commonGitDir, 'packed-refs'), 'utf8');
    const suffix = ` ${refName}`;
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      if (line.endsWith(suffix)) {
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx > 0) {
          return line.slice(0, spaceIdx).trim();
        }
      }
    }
  } catch {
    // packed-refs may not exist.
  }
  return null;
}

async function resolveHeadToken(gitDir: string): Promise<string> {
  const headContent = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
  if (!headContent.startsWith('ref:')) {
    return headContent;
  }

  const refName = headContent.slice(4).trim();
  try {
    const looseRefSha = (await readFile(join(gitDir, refName), 'utf8')).trim();
    return `${headContent}:${looseRefSha}`;
  } catch {
    // Ref may live in the common git dir (linked worktrees) or packed-refs.
  }

  const commonGitDir = await resolveCommonGitDir(gitDir);
  if (commonGitDir !== gitDir) {
    try {
      const commonRefSha = (await readFile(join(commonGitDir, refName), 'utf8')).trim();
      return `${headContent}:${commonRefSha}`;
    } catch {
      // Fall through to packed-refs lookup.
    }
  }

  const packedSha = await readPackedRef(commonGitDir, refName);
  if (packedSha) {
    return `${headContent}:${packedSha}`;
  }

  return `${headContent}:unborn`;
}

async function computeSnapshotCacheKey(repoPath?: string): Promise<SnapshotCacheKey | null> {
  try {
    const targetDir = repoPath ?? process.cwd();
    const locations = await findGitLocations(targetDir);
    if (!locations) {
      return null;
    }

    const [headToken, indexToken] = await Promise.all([
      resolveHeadToken(locations.gitDir),
      stat(join(locations.gitDir, 'index'))
        .then((indexStat) => `${indexStat.mtimeMs}:${indexStat.size}`)
        .catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') {
            return 'no-index';
          }
          throw err;
        })
    ]);

    return {
      repoRoot: locations.repoRoot,
      key: `${locations.repoRoot}\0${headToken}\0${indexToken}`
    };
  } catch {
    return null;
  }
}

export async function loadRepoSnapshot(options: LoadRepoSnapshotOptions): Promise<RepoSnapshot> {
  if (options.demo) {
    return DEMO_REPOS[0];
  }

  const targetDir = options.repoPath ?? process.cwd();

  try {
    const root = await runGit(targetDir, ['rev-parse', '--show-toplevel']);
    const repoName = basename(root);
    const logFormat = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%s%x1f%D';

    const [headBranchRaw, headSha, statusOut, branchOut, logOut, batchedPatchesOut] = await Promise.all([
      runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(root, ['rev-parse', 'HEAD']),
      runGit(root, ['--no-optional-locks', 'status', '--porcelain']),
      runGit(root, ['for-each-ref', '--format=%(refname:short)|%(objectname)|%(HEAD)', 'refs/heads']),
      runGit(root, ['log', '-n', '12', `--format=${logFormat}`]),
      runGit(root, ['log', '-n', '5', '-p', '--cc', '--unified=3', `--format=${COMMIT_PATCH_MARKER}%H`]).catch(
        () => ''
      )
    ]);

    const headBranch = headBranchRaw || 'HEAD';

    const workingTree: WorkingTreeEntry[] = statusOut
      ? statusOut.split(/\r?\n/).filter(Boolean).map((line) => {
          const code = line.slice(0, 2);
          const filePath = line.slice(3).trim();
          const status: WorkingTreeEntry['status'] =
            code.startsWith('?') ? 'untracked' : code[0] !== ' ' ? 'staged' : 'modified';
          return { path: filePath, status, additions: 0, deletions: 0 };
        })
      : [];

    const branches: BranchRef[] = branchOut
      ? branchOut.split(/\r?\n/).filter(Boolean).map((row, idx) => {
          const [name, sha, headFlag] = row.split('|');
          return {
            name,
            sha,
            isHead: headFlag === '*',
            laneColorIndex: idx % 6
          };
        })
      : [{ name: headBranch, sha: headSha, isHead: true, laneColorIndex: 0 }];

    const patchBySha = splitBatchedCommitPatches(batchedPatchesOut);
    const commits: CommitNode[] = logOut
      ? logOut.split(/\r?\n/).filter(Boolean).map((line, index) => {
          const [sha, parentsRaw, author, email, timestamp, relativeTime, subject, refsRaw] = line.split('\x1f');
          const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [];
          const refs = refsRaw
            ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean)
            : [];
          const rawPatch = index < 5 ? (patchBySha.get(sha) ?? '') : '';
          const files = parseUnifiedDiff(rawPatch);
          const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
          const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
          return {
            sha,
            shortSha: sha.slice(0, 7),
            parents,
            author,
            authorHandle: `@${email.split('@')[0] || author.toLowerCase().replace(/\s+/g, '-')}`,
            timestamp,
            relativeTime,
            subject,
            refs,
            signed: false,
            files,
            totalAdditions,
            totalDeletions
          };
        })
      : [];

    if (commits.length === 0) {
      throw new Error(`Git repository at "${targetDir}" has no commits. Pass --demo to use demo data.`);
    }

    return {
      id: repoName,
      org: 'local',
      name: repoName,
      fullName: `local/${repoName}`,
      defaultBranch: 'main',
      headBranch,
      headSha,
      license: 'AGPL-3.0-or-later',
      dirtyCount: workingTree.length,
      workingTree,
      branches,
      commits,
      pr: {
        number: 1,
        title: `Working comparison: ${headBranch} -> main`,
        baseRef: 'main',
        headRef: headBranch,
        author: commits[0]?.author ?? 'local',
        summary: 'Local Git repository inspection via hypergit CLI/MCP adapter.',
        comments: []
      }
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to load Git repository at "${targetDir}": ${detail}`);
  }
}

export function createSnapshotLoader(config: SnapshotLoaderOptions = {}): SnapshotLoader {
  const ttlMs = config.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = Math.max(1, config.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES);
  const loader = config.loader ?? loadRepoSnapshot;

  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<RepoSnapshot>>();

  return {
    async load(options: LoadRepoSnapshotOptions): Promise<RepoSnapshot> {
      if (options.demo) {
        return DEMO_REPOS[0];
      }

      const keyInfo = await computeSnapshotCacheKey(options.repoPath);
      if (!keyInfo) {
        return loader(options);
      }

      const { key, repoRoot } = keyInfo;
      const now = Date.now();
      const cached = cache.get(key);
      if (cached) {
        if (cached.expiresAt > now) {
          // Refresh LRU order on cache hit.
          cache.delete(key);
          cache.set(key, cached);
          return cached.snapshot;
        }
        cache.delete(key);
      }

      const existingInFlight = inFlight.get(key);
      if (existingInFlight) {
        return existingInFlight;
      }

      const requestPromise = loader(options).then(
        (snapshot) => {
          inFlight.delete(key);
          const completedAt = Date.now();
          for (const [entryKey, entry] of cache) {
            if (entry.expiresAt <= completedAt || entry.repoRoot === repoRoot) {
              cache.delete(entryKey);
            }
          }
          while (cache.size >= maxEntries) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) break;
            cache.delete(oldestKey);
          }
          if (ttlMs > 0) {
            cache.set(key, {
              repoRoot,
              snapshot,
              expiresAt: completedAt + ttlMs
            });
          }
          return snapshot;
        },
        (err) => {
          inFlight.delete(key);
          throw err;
        }
      );

      inFlight.set(key, requestPromise);
      return requestPromise;
    },

    clear(): void {
      cache.clear();
      inFlight.clear();
    }
  };
}
