import { execFile, spawn } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { parseUnifiedDiff } from '../src/core/engine.js';
import type {
  BranchRef,
  CommitNode,
  DiffFile,
  DiffLine,
  RepoSnapshot,
  WorkingTreeEntry
} from '../src/core/types.js';

const execFileAsync = promisify(execFile);
const GIT_META_MAX_BUFFER = 20 * 1024 * 1024;
const DEFAULT_GIT_DIFF_MAX_BYTES = 64 * 1024 * 1024;
const COMMIT_PATCH_MARKER = '\x1eHYPERGIT_COMMIT_PATCH\x1f';
const DEFAULT_CACHE_TTL_MS = 1500;
const DEFAULT_CACHE_MAX_ENTRIES = 16;

export class DiffLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiffLoadError';
  }
}

export interface LoadRepoSnapshotOptions {
  repoPath?: string;
  demo?: boolean;
  stagedOnly?: boolean;
  base?: string;
  head?: string;
  maxDiffBytes?: number;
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

function resolveMaxDiffBytes(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const envVal = process.env.HYPERGIT_MAX_DIFF_BYTES;
  if (envVal) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_GIT_DIFF_MAX_BYTES;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_META_MAX_BUFFER
  });
  return stdout.trimEnd();
}

async function runGitStreaming(cwd: string, args: string[], maxBytes: number): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    const finishResolve = (value: string) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        child.kill('SIGTERM');
        finishReject(
          new DiffLoadError(
            `Git diff size exceeded limit of ${maxBytes} bytes while running: git ${args.join(' ')}`
          )
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < 65536) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      finishReject(new DiffLoadError(`Failed to execute git ${args[0]}: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        finishReject(
          new DiffLoadError(
            `git ${args.join(' ')} failed with exit code ${code}${stderrText ? `: ${stderrText}` : ''}`
          )
        );
        return;
      }
      finishResolve(Buffer.concat(stdoutChunks).toString('utf8').trimEnd());
    });
  });
}

function classifyLicenseText(content: string): string | null {
  const spdxMatch = /SPDX-License-Identifier:\s*([A-Za-z0-9.+-]+)/i.exec(content);
  if (spdxMatch) {
    return spdxMatch[1].trim();
  }

  const normalized = content.toLowerCase();
  if (normalized.includes('gnu affero general public license')) {
    if (normalized.includes('version 3')) {
      return normalized.includes('any later version') ? 'AGPL-3.0-or-later' : 'AGPL-3.0-only';
    }
    return 'AGPL-3.0-or-later';
  }
  if (normalized.includes('gnu lesser general public license')) {
    if (normalized.includes('version 3')) {
      return normalized.includes('any later version') ? 'LGPL-3.0-or-later' : 'LGPL-3.0-only';
    }
    return 'LGPL-2.1-or-later';
  }
  if (normalized.includes('gnu general public license')) {
    if (normalized.includes('version 3')) {
      return normalized.includes('any later version') ? 'GPL-3.0-or-later' : 'GPL-3.0-only';
    }
    if (normalized.includes('version 2')) {
      return normalized.includes('any later version') ? 'GPL-2.0-or-later' : 'GPL-2.0-only';
    }
    return 'GPL-3.0-or-later';
  }
  if (normalized.includes('apache license') && normalized.includes('version 2.0')) {
    return 'Apache-2.0';
  }
  if (
    normalized.includes('mit license') ||
    normalized.includes('permission is hereby granted, free of charge')
  ) {
    return 'MIT';
  }
  if (normalized.includes('mozilla public license') && normalized.includes('2.0')) {
    return 'MPL-2.0';
  }
  if (
    normalized.includes('isc license') ||
    normalized.includes('permission to use, copy, modify, and/or distribute this software')
  ) {
    return 'ISC';
  }
  if (normalized.includes('redistribution and use in source and binary forms')) {
    if (
      normalized.includes('neither the name of') ||
      normalized.includes('nor the names of its contributors')
    ) {
      return 'BSD-3-Clause';
    }
    return 'BSD-2-Clause';
  }
  if (normalized.includes('this is free and unencumbered software released into the public domain')) {
    return 'Unlicense';
  }

  return null;
}

async function detectPackageMetadataLicense(root: string): Promise<string | null> {
  try {
    const pkgRaw = await readFile(join(root, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { license?: unknown };
    if (typeof pkg.license === 'string' && pkg.license.trim()) {
      return pkg.license.trim();
    }
  } catch {
    // package.json may not exist or be invalid JSON.
  }

  try {
    const cargoRaw = await readFile(join(root, 'Cargo.toml'), 'utf8');
    const match = /^\s*license\s*=\s*"([^"]+)"/m.exec(cargoRaw);
    if (match && match[1].trim()) {
      return match[1].trim();
    }
  } catch {
    // Cargo.toml may not exist.
  }

  return null;
}

export async function detectRepoLicense(
  root: string
): Promise<{ license: string; licenseFile: string | null }> {
  const candidates = [
    'license',
    'license.md',
    'license.txt',
    'copying',
    'copying.md',
    'copying.txt'
  ];

  try {
    const entries = await readdir(root);
    const byLower = new Map(entries.map((name) => [name.toLowerCase(), name]));
    for (const candidate of candidates) {
      const actualName = byLower.get(candidate);
      if (!actualName) continue;
      const fullPath = join(root, actualName);
      const fileStat = await stat(fullPath).catch(() => null);
      if (!fileStat?.isFile()) continue;

      const content = await readFile(fullPath, 'utf8');
      const classified = classifyLicenseText(content);
      if (classified) {
        return { license: classified, licenseFile: actualName };
      }
      const metaLicense = await detectPackageMetadataLicense(root);
      if (metaLicense) {
        return { license: metaLicense, licenseFile: actualName };
      }
      if (content.trim().length > 0) {
        return { license: 'Custom', licenseFile: actualName };
      }
    }
  } catch {
    // Fall through to metadata inspection.
  }

  const metaLicense = await detectPackageMetadataLicense(root);
  if (metaLicense) {
    return { license: metaLicense, licenseFile: null };
  }

  return { license: 'UNKNOWN', licenseFile: null };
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

async function loadBranchRangeDiff(
  root: string,
  baseRef: string,
  headRef: string,
  maxDiffBytes: number
): Promise<DiffFile[]> {
  // Verify both refs resolve to valid commits so invalid refs fail closed immediately.
  try {
    await runGit(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  } catch (err) {
    throw new DiffLoadError(
      `Invalid base ref "${baseRef}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    await runGit(root, ['rev-parse', '--verify', `${headRef}^{commit}`]);
  } catch (err) {
    throw new DiffLoadError(
      `Invalid head ref "${headRef}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    const rawRangeDiff = await runGitStreaming(
      root,
      ['diff', '--unified=3', '--no-color', '--no-ext-diff', `${baseRef}...${headRef}`],
      maxDiffBytes
    );
    return parseUnifiedDiff(rawRangeDiff);
  } catch (err) {
    // Only fall back to two-dot diff when commits share no merge-base (e.g. orphan histories).
    if (err instanceof DiffLoadError && /no merge base/i.test(err.message)) {
      const rawTwoDot = await runGitStreaming(
        root,
        ['diff', '--unified=3', '--no-color', '--no-ext-diff', `${baseRef}..${headRef}`],
        maxDiffBytes
      );
      return parseUnifiedDiff(rawTwoDot);
    }
    throw err;
  }
}

function detectFileLanguage(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    rs: 'rust',
    py: 'python',
    go: 'go',
    json: 'json',
    md: 'markdown',
    css: 'css',
    html: 'html',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'toml',
    sh: 'bash'
  };
  return map[ext] ?? 'text';
}

const MAX_UNTRACKED_PREVIEW_BYTES = 512 * 1024;

async function buildUntrackedDiffFile(root: string, filePath: string): Promise<DiffFile> {
  const fullPath = join(root, filePath);
  const language = detectFileLanguage(filePath);
  try {
    const fileStat = await stat(fullPath);
    if (!fileStat.isFile()) {
      return {
        path: filePath,
        status: 'added',
        language,
        additions: 0,
        deletions: 0,
        hunks: []
      };
    }

    const buf = await readFile(fullPath);
    const slice = buf.length > MAX_UNTRACKED_PREVIEW_BYTES ? buf.subarray(0, MAX_UNTRACKED_PREVIEW_BYTES) : buf;
    // Detect binary files by checking for NUL bytes in the first 8 KiB.
    const probeLen = Math.min(slice.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        return {
          path: filePath,
          status: 'added',
          language,
          additions: 0,
          deletions: 0,
          hunks: []
        };
      }
    }

    if (slice.length === 0) {
      return {
        path: filePath,
        status: 'added',
        language,
        additions: 0,
        deletions: 0,
        hunks: []
      };
    }

    const text = slice.toString('utf8');
    const rawLines = text.split(/\r?\n/);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    const lines: DiffLine[] = rawLines.map((content, idx) => ({
      type: 'add',
      oldLine: null,
      newLine: idx + 1,
      content
    }));
    if (buf.length > MAX_UNTRACKED_PREVIEW_BYTES) {
      lines.push({
        type: 'context' as const,
        oldLine: null,
        newLine: null,
        content: `… (truncated untracked file preview at ${MAX_UNTRACKED_PREVIEW_BYTES} bytes)`
      });
    }

    return {
      path: filePath,
      status: 'added',
      language,
      additions: rawLines.length,
      deletions: 0,
      hunks:
        lines.length > 0
          ? [
              {
                header: `@@ -0,0 +1,${rawLines.length} @@`,
                oldStart: 0,
                oldCount: 0,
                newStart: 1,
                newCount: rawLines.length,
                lines
              }
            ]
          : []
    };
  } catch {
    return {
      path: filePath,
      status: 'added',
      language,
      additions: 0,
      deletions: 0,
      hunks: []
    };
  }
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return raw;
}

export async function loadRepoSnapshot(options: LoadRepoSnapshotOptions): Promise<RepoSnapshot> {
  if (options.demo) {
    return DEMO_REPOS[0];
  }

  const targetDir = options.repoPath ?? process.cwd();
  const maxDiffBytes = resolveMaxDiffBytes(options.maxDiffBytes);

  let root: string;
  try {
    root = await runGit(targetDir, ['rev-parse', '--show-toplevel']);
  } catch {
    if (!options.repoPath && !options.stagedOnly && !options.base && !options.head) {
      return DEMO_REPOS[0];
    }
    throw new DiffLoadError(`Not a Git repository: ${targetDir}`);
  }

  const repoName = basename(root);
  const logFormat = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%s%x1f%D';

  const [headBranchRaw, headShaRaw, statusOut, branchOut, licenseInfo] = await Promise.all([
    runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() =>
      runGit(root, ['symbolic-ref', '--short', 'HEAD']).catch(() => 'HEAD')
    ),
    runGit(root, ['rev-parse', 'HEAD']).catch(() => ''),
    runGit(root, ['-c', 'core.quotepath=false', '--no-optional-locks', 'status', '--porcelain', '-uall']),
    runGit(root, ['for-each-ref', '--format=%(refname:short)|%(objectname)|%(HEAD)', 'refs/heads']),
    detectRepoLicense(root)
  ]);

  const hasHeadCommit = headShaRaw.length > 0;
  const headBranch = headBranchRaw || 'HEAD';
  const headSha = hasHeadCommit ? headShaRaw : '0000000000000000000000000000000000000000';

  const rawWorkingTree = statusOut
    ? statusOut.split(/\r?\n/).filter(Boolean).map((line) => {
        const indexStatus = line[0] ?? ' ';
        const worktreeStatus = line[1] ?? ' ';
        const rawPath = line.slice(3).trim();
        let filePath = unquoteGitPath(rawPath);
        let oldPath: string | undefined;
        if ((indexStatus === 'R' || indexStatus === 'C') && rawPath.includes(' -> ')) {
          const [fromRaw, toRaw] = rawPath.split(' -> ');
          oldPath = unquoteGitPath(fromRaw.trim());
          filePath = unquoteGitPath(toRaw.trim());
        }
        const isUntracked = indexStatus === '?' && worktreeStatus === '?';
        const staged = !isUntracked && indexStatus !== ' ';
        const unstaged = isUntracked || worktreeStatus !== ' ';
        const status: WorkingTreeEntry['status'] = isUntracked
          ? 'untracked'
          : staged
            ? 'staged'
            : 'modified';
        return {
          path: filePath,
          oldPath,
          status,
          indexStatus,
          worktreeStatus,
          staged,
          unstaged
        };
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

  const defaultBranch = branches.some((b) => b.name === 'main')
    ? 'main'
    : branches.some((b) => b.name === 'master')
      ? 'master'
      : headBranch;

  const needCommitPatches = hasHeadCommit && !options.stagedOnly && !options.base && !options.head;
  const hasStaged = rawWorkingTree.some((e) => e.staged);
  const hasUnstagedTracked = rawWorkingTree.some((e) => e.unstaged && e.status !== 'untracked');
  const untrackedEntries = rawWorkingTree.filter((e) => e.status === 'untracked');
  const loadWorkingDiffs = !options.stagedOnly && !options.base && !options.head;

  const [logOut, batchedPatchesOut, stagedFiles, unstagedTrackedFiles, untrackedDiffFiles, prRangeFiles] =
    await Promise.all([
      hasHeadCommit ? runGit(root, ['log', '-n', '12', `--format=${logFormat}`]) : Promise.resolve(''),
      needCommitPatches
        ? runGitStreaming(
            root,
            ['log', '-n', '5', '-p', '--cc', '--unified=3', `--format=${COMMIT_PATCH_MARKER}%H`],
            maxDiffBytes
          )
        : Promise.resolve(''),
      options.stagedOnly || (loadWorkingDiffs && hasStaged)
        ? runGitStreaming(
            root,
            ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff'],
            maxDiffBytes
          ).then((raw) => parseUnifiedDiff(raw))
        : Promise.resolve([] as DiffFile[]),
      loadWorkingDiffs && hasUnstagedTracked
        ? runGitStreaming(
            root,
            ['diff', '--unified=3', '--no-color', '--no-ext-diff'],
            maxDiffBytes
          ).then((raw) => parseUnifiedDiff(raw))
        : Promise.resolve([] as DiffFile[]),
      loadWorkingDiffs && untrackedEntries.length > 0
        ? Promise.all(untrackedEntries.map((entry) => buildUntrackedDiffFile(root, entry.path)))
        : Promise.resolve([] as DiffFile[]),
      options.base || options.head
        ? loadBranchRangeDiff(root, options.base ?? defaultBranch, options.head ?? 'HEAD', maxDiffBytes)
        : Promise.resolve(undefined)
    ]);

  const unstagedFiles: DiffFile[] = [...unstagedTrackedFiles, ...untrackedDiffFiles];
  const stagedByPath = new Map(stagedFiles.map((f) => [f.path, f]));
  const unstagedByPath = new Map(unstagedFiles.map((f) => [f.path, f]));

  const workingTree: WorkingTreeEntry[] = rawWorkingTree.map((entry) => {
    const stagedDiff = stagedByPath.get(entry.path);
    const unstagedDiff = unstagedByPath.get(entry.path);
    const stagedAdditions = stagedDiff?.additions ?? 0;
    const stagedDeletions = stagedDiff?.deletions ?? 0;
    const unstagedAdditions = unstagedDiff?.additions ?? 0;
    const unstagedDeletions = unstagedDiff?.deletions ?? 0;
    return {
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
      staged: entry.staged,
      unstaged: entry.unstaged,
      stagedAdditions,
      stagedDeletions,
      unstagedAdditions,
      unstagedDeletions,
      additions: stagedAdditions + unstagedAdditions,
      deletions: stagedDeletions + unstagedDeletions
    };
  });

  const patchBySha = splitBatchedCommitPatches(batchedPatchesOut);
  const commits: CommitNode[] = logOut
    ? logOut.split(/\r?\n/).filter(Boolean).map((line, index) => {
        const [sha, parentsRaw, author, email, timestamp, relativeTime, subject, refsRaw] =
          line.split('\x1f');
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

  const fallbackCommit: CommitNode = {
    sha: headSha,
    shortSha: headSha.slice(0, 7),
    parents: [],
    author: 'local',
    authorHandle: '@local',
    timestamp: new Date().toISOString(),
    relativeTime: 'unborn',
    subject: '(unborn HEAD)',
    refs: [headBranch],
    signed: false,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0
  };

  const resolvedBaseRef = options.base ?? defaultBranch;
  const resolvedHeadRef = options.head ?? headBranch;

  return {
    id: repoName,
    org: 'local',
    name: repoName,
    fullName: `local/${repoName}`,
    defaultBranch,
    headBranch,
    headSha,
    license: licenseInfo.license,
    licenseFile: licenseInfo.licenseFile,
    dirtyCount: workingTree.length,
    workingTree,
    branches,
    commits: commits.length > 0 ? commits : [fallbackCommit],
    pr: {
      number: 1,
      title: `Working comparison: ${resolvedHeadRef} -> ${resolvedBaseRef}`,
      baseRef: resolvedBaseRef,
      headRef: resolvedHeadRef,
      author: commits[0]?.author ?? 'local',
      summary: 'Local Git repository inspection via hypergit CLI/MCP adapter.',
      comments: []
    },
    stagedFiles,
    unstagedFiles,
    prRangeFiles
  };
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

      const scopeSuffix = `\0${options.stagedOnly ? 'staged' : ''}\0${options.base ?? ''}\0${options.head ?? ''}`;
      const key = `${keyInfo.key}${scopeSuffix}`;
      const { repoRoot } = keyInfo;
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
