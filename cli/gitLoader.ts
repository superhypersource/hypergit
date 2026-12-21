import { spawn, type ChildProcess } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { parseUnifiedDiff } from '../src/core/engine.js';
import type {
  BranchRef,
  CommitNode,
  DiffFile,
  DiffLine,
  PrGateCheck,
  RepoSnapshot,
  WorkingTreeEntry
} from '../src/core/types.js';

const GIT_META_MAX_BUFFER = 20 * 1024 * 1024;
const DEFAULT_GIT_DIFF_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_GIT_STREAM_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const COMMIT_PATCH_MARKER = '\x1eHYPERGIT_COMMIT_PATCH\x1f';
const DEFAULT_CACHE_TTL_MS = 1500;
const DEFAULT_CACHE_MAX_ENTRIES = 16;

export interface RunGitOptions {
  timeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  gitBin?: string;
  signal?: AbortSignal;
}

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
  rev?: string;
  limit?: number;
  runChecks?: boolean;
  checkTimeoutMs?: number;
  maxDiffBytes?: number;
  signal?: AbortSignal;
}

export interface SnapshotLoaderOptions {
  ttlMs?: number;
  maxEntries?: number;
  loader?: (options: LoadRepoSnapshotOptions) => Promise<RepoSnapshot>;
}

export interface SnapshotLoader {
  load: (options: LoadRepoSnapshotOptions) => Promise<RepoSnapshot>;
  invalidate?: (repoPath?: string) => Promise<void>;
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

export function resolveMaxDiffBytes(explicit?: number): number {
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

function resolveCheckTimeoutMs(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const envVal = process.env.HYPERGIT_CHECK_TIMEOUT_MS;
  if (envVal) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_CHECK_TIMEOUT_MS;
}

function resolveGitTimeoutMs(explicit: number | undefined, fallbackMs: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const envVal = process.env.HYPERGIT_GIT_TIMEOUT_MS;
  if (envVal) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallbackMs;
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Operation aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function normalizeRunGitOptions(optionsOrSignal?: RunGitOptions | AbortSignal): RunGitOptions {
  if (!optionsOrSignal) return {};
  if (typeof (optionsOrSignal as AbortSignal).aborted === 'boolean') {
    return { signal: optionsOrSignal as AbortSignal };
  }
  return optionsOrSignal as RunGitOptions;
}

function terminateChildWithEscalation(child: ChildProcess, killGraceMs: number): () => void {
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore if already exited
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore if already exited
    }
  }, killGraceMs);
  killTimer.unref?.();

  const clear = () => {
    clearTimeout(killTimer);
  };
  child.once('exit', clear);
  child.once('close', clear);
  return clear;
}

export async function runGit(
  cwd: string,
  args: string[],
  optionsOrSignal: RunGitOptions | AbortSignal = {}
): Promise<string> {
  const options = normalizeRunGitOptions(optionsOrSignal);
  const { signal } = options;
  throwIfAborted(signal);

  const timeoutMs = resolveGitTimeoutMs(options.timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
  const killGraceMs =
    options.killGraceMs !== undefined && Number.isFinite(options.killGraceMs) && options.killGraceMs > 0
      ? Math.floor(options.killGraceMs)
      : DEFAULT_KILL_GRACE_MS;
  const gitBin = options.gitBin ?? 'git';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(options.env ?? {})
  };
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(gitBin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const finishResolve = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };

    const onAbort = () => {
      terminateChildWithEscalation(child, killGraceMs);
      finishReject(createAbortError(signal));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChildWithEscalation(child, killGraceMs);
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > GIT_META_MAX_BUFFER) {
        terminateChildWithEscalation(child, killGraceMs);
        finishReject(
          new Error(`git ${args.join(' ')} output exceeded maxBuffer (${GIT_META_MAX_BUFFER} bytes)`)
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
      finishReject(err);
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      if (timedOut) {
        const err = new Error(
          `git ${args.join(' ')} timed out after ${timeoutMs}ms`
        ) as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        err.code = 'ETIMEDOUT';
        err.killed = true;
        err.signal = exitSignal ?? 'SIGTERM';
        finishReject(err);
        return;
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        finishReject(
          new Error(
            `git ${args.join(' ')} failed with exit code ${code ?? exitSignal}${stderrText ? `: ${stderrText}` : ''}`
          )
        );
        return;
      }
      finishResolve(Buffer.concat(stdoutChunks).toString('utf8').trimEnd());
    });
  });
}

export async function runGitStreaming(
  cwd: string,
  args: string[],
  maxBytes: number,
  optionsOrSignal: RunGitOptions | AbortSignal = {}
): Promise<string> {
  const options = normalizeRunGitOptions(optionsOrSignal);
  const { signal } = options;
  throwIfAborted(signal);

  const timeoutMs = resolveGitTimeoutMs(options.timeoutMs, DEFAULT_GIT_STREAM_TIMEOUT_MS);
  const killGraceMs =
    options.killGraceMs !== undefined && Number.isFinite(options.killGraceMs) && options.killGraceMs > 0
      ? Math.floor(options.killGraceMs)
      : DEFAULT_KILL_GRACE_MS;
  const gitBin = options.gitBin ?? 'git';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(options.env ?? {})
  };

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(gitBin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const finishResolve = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };

    const onAbort = () => {
      terminateChildWithEscalation(child, killGraceMs);
      finishReject(createAbortError(signal));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChildWithEscalation(child, killGraceMs);
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        terminateChildWithEscalation(child, killGraceMs);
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

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      if (timedOut) {
        const err = new DiffLoadError(
          `git ${args.join(' ')} timed out after ${timeoutMs}ms`
        ) as DiffLoadError & { code?: string; killed?: boolean; signal?: string };
        err.code = 'ETIMEDOUT';
        err.killed = true;
        err.signal = exitSignal ?? 'SIGTERM';
        finishReject(err);
        return;
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        finishReject(
          new DiffLoadError(
            `git ${args.join(' ')} failed with exit code ${code ?? exitSignal}${stderrText ? `: ${stderrText}` : ''}`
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
  maxDiffBytes: number,
  signal?: AbortSignal
): Promise<DiffFile[]> {
  throwIfAborted(signal);
  // Verify both refs resolve to valid commits so invalid refs fail closed immediately.
  try {
    await runGit(root, ['rev-parse', '--verify', `${baseRef}^{commit}`], signal);
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal);
    throw new DiffLoadError(
      `Invalid base ref "${baseRef}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    await runGit(root, ['rev-parse', '--verify', `${headRef}^{commit}`], signal);
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal);
    throw new DiffLoadError(
      `Invalid head ref "${headRef}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    const rawRangeDiff = await runGitStreaming(
      root,
      ['diff', '--unified=3', '--no-color', '--no-ext-diff', `${baseRef}...${headRef}`],
      maxDiffBytes,
      signal
    );
    return parseUnifiedDiff(rawRangeDiff);
  } catch (err) {
    // Only fall back to two-dot diff when commits share no merge-base (e.g. orphan histories).
    if (err instanceof DiffLoadError && /no merge base/i.test(err.message)) {
      const rawTwoDot = await runGitStreaming(
        root,
        ['diff', '--unified=3', '--no-color', '--no-ext-diff', `${baseRef}..${headRef}`],
        maxDiffBytes,
        signal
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

function normalizeNumstatPath(rawPath: string): string {
  const braceRename = rawPath.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1');
  if (braceRename !== rawPath) {
    return braceRename.replace(/\/+/g, '/');
  }
  const simpleRename = /^.+ => (.+)$/.exec(rawPath);
  if (simpleRename) {
    return simpleRename[1];
  }
  return rawPath;
}

function parseNumstatOutput(raw: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  if (!raw) return stats;
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const filePath = normalizeNumstatPath(parts.slice(2).join('\t').trim());
    const prev = stats.get(filePath);
    if (prev) {
      prev.additions += additions;
      prev.deletions += deletions;
    } else {
      stats.set(filePath, { additions, deletions });
    }
  }
  return stats;
}

interface BoundedCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  enoent: boolean;
  output: string;
  durationMs: number;
}

async function runBoundedCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<BoundedCommandResult> {
  const startedAt = Date.now();
  const isWindows = process.platform === 'win32';
  const useProcessGroup = !isWindows;
  // Since Node 20.12+/22+, spawning .cmd/.bat files without a shell is rejected
  // with EINVAL on Windows (CVE-2024-27980 hardening), so wrap batch shims.
  const needsShell = isWindows && /\.(?:cmd|bat)$/i.test(command);
  const spawnCommand = needsShell && /\s/.test(command) ? `"${command}"` : command;
  return new Promise<BoundedCommandResult>((resolvePromise) => {
    const child = spawn(spawnCommand, args, {
      cwd,
      detached: useProcessGroup,
      shell: needsShell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    const maxCaptureBytes = 64 * 1024;
    let settled = false;
    let timedOut = false;

    const killTree = (signal: NodeJS.Signals) => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Process group may already have exited.
        }
      }
      if (isWindows && child.pid) {
        try {
          const taskkill = spawn(
            join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/pid', String(child.pid), '/T', '/F'],
            { stdio: 'ignore', windowsHide: true }
          );
          taskkill.on('error', () => {});
          return;
        } catch {
          // Fall through to child.kill below.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

    const finish = (result: Omit<BoundedCommandResult, 'durationMs'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        ...result,
        durationMs: Math.max(1, Date.now() - startedAt)
      });
    };

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => {
        killTree('SIGKILL');
        const output = Buffer.concat(chunks).toString('utf8').trim();
        finish({
          exitCode: null,
          timedOut: true,
          enoent: false,
          output
        });
      }, 200);
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      if (capturedBytes >= maxCaptureBytes) return;
      const remaining = maxCaptureBytes - capturedBytes;
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      capturedBytes += Math.min(chunk.length, remaining);
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        timedOut: false,
        enoent: err?.code === 'ENOENT',
        output: err.message
      });
    });

    child.on('close', (code) => {
      const output = Buffer.concat(chunks).toString('utf8').trim();
      finish({
        exitCode: code,
        timedOut,
        enoent: false,
        output
      });
    });
  });
}

function summarizeOutput(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tail = lines.slice(-2).join(' | ');
  return tail.length > 180 ? `${tail.slice(0, 177)}...` : tail;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

async function runTypeScriptGateCheck(
  root: string,
  timeoutMs: number
): Promise<Omit<PrGateCheck, 'id' | 'label'> | undefined> {
  const pkgPath = join(root, 'package.json');
  if (!(await fileExists(pkgPath))) {
    return undefined;
  }

  let hasTypecheckScript = false;
  try {
    const raw = await readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    hasTypecheckScript =
      typeof pkg.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim().length > 0;
  } catch {
    return {
      status: 'fail',
      detail: 'Invalid package.json in repository root',
      durationMs: 1
    };
  }

  let command: string;
  let args: string[];
  let labelCmd: string;

  if (hasTypecheckScript) {
    command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    args = ['run', 'typecheck'];
    labelCmd = 'npm run typecheck';
  } else if (await fileExists(join(root, 'tsconfig.json'))) {
    const localTsc = join(
      root,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
    );
    if (await fileExists(localTsc)) {
      command = localTsc;
      args = ['--noEmit'];
    } else {
      command = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
      args = ['--noEmit'];
    }
    labelCmd = 'tsc --noEmit';
  } else {
    return {
      status: 'skip',
      detail: 'Skipped — package.json has no typecheck script and no tsconfig.json',
      durationMs: 0
    };
  }

  const res = await runBoundedCommand(command, args, root, timeoutMs);
  if (res.enoent) {
    return {
      status: 'skip',
      detail: `Skipped — ${command} binary not found in PATH`,
      durationMs: res.durationMs
    };
  }
  if (res.timedOut) {
    return {
      status: 'fail',
      detail: `${labelCmd} timed out after ${timeoutMs}ms`,
      durationMs: res.durationMs
    };
  }
  if (res.exitCode === 0) {
    return {
      status: 'pass',
      detail: `${labelCmd} passed`,
      durationMs: res.durationMs
    };
  }
  const excerpt = summarizeOutput(res.output);
  return {
    status: 'fail',
    detail: `${labelCmd} failed (exit ${res.exitCode})${excerpt ? `: ${excerpt}` : ''}`,
    durationMs: res.durationMs
  };
}

async function runRustGateCheck(
  root: string,
  timeoutMs: number
): Promise<Omit<PrGateCheck, 'id' | 'label'> | undefined> {
  let cargoDir: string | null = null;
  if (await fileExists(join(root, 'Cargo.toml'))) {
    cargoDir = root;
  } else if (await fileExists(join(root, 'rust', 'Cargo.toml'))) {
    cargoDir = join(root, 'rust');
  }

  if (!cargoDir) {
    return undefined;
  }

  const res = await runBoundedCommand('cargo', ['test'], cargoDir, timeoutMs);
  if (res.enoent) {
    return {
      status: 'skip',
      detail: 'Skipped — cargo binary not found in PATH',
      durationMs: res.durationMs
    };
  }
  if (res.timedOut) {
    return {
      status: 'fail',
      detail: `cargo test timed out after ${timeoutMs}ms`,
      durationMs: res.durationMs
    };
  }
  if (res.exitCode === 0) {
    return {
      status: 'pass',
      detail: 'cargo test passed',
      durationMs: res.durationMs
    };
  }
  const excerpt = summarizeOutput(res.output);
  return {
    status: 'fail',
    detail: `cargo test failed (exit ${res.exitCode})${excerpt ? `: ${excerpt}` : ''}`,
    durationMs: res.durationMs
  };
}

async function runPrGateChecks(
  root: string,
  timeoutMs: number
): Promise<RepoSnapshot['checkResults']> {
  const [tsResult, rustResult] = await Promise.all([
    runTypeScriptGateCheck(root, timeoutMs),
    runRustGateCheck(root, timeoutMs)
  ]);

  if (!tsResult && !rustResult) {
    return undefined;
  }

  const results: NonNullable<RepoSnapshot['checkResults']> = {};
  if (tsResult) results['gate-ts'] = tsResult;
  if (rustResult) results['gate-rust'] = rustResult;
  return results;
}

function parseCommitMetadataLine(line: string, rawPatch: string): CommitNode {
  const [sha, parentsRaw, author, email, timestamp, relativeTime, subject, refsRaw] =
    line.split('\x1f');
  const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [];
  const refs = refsRaw
    ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean)
    : [];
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
}

export async function loadRepoSnapshot(options: LoadRepoSnapshotOptions): Promise<RepoSnapshot> {
  const { signal } = options;
  throwIfAborted(signal);
  if (options.demo) {
    return DEMO_REPOS[0];
  }

  const targetDir = options.repoPath ?? process.cwd();
  const maxDiffBytes = resolveMaxDiffBytes(options.maxDiffBytes);
  const checkTimeoutMs = resolveCheckTimeoutMs(options.checkTimeoutMs);

  let root: string;
  try {
    root = await runGit(targetDir, ['rev-parse', '--show-toplevel'], signal);
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal);
    if (!options.repoPath && !options.stagedOnly && !options.base && !options.head) {
      return DEMO_REPOS[0];
    }
    throw new DiffLoadError(`Not a Git repository: ${targetDir}`);
  }

  const repoName = basename(root);
  const logFormat = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%s%x1f%D';
  const logLimit =
    options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), 1000)
      : 12;

  const [
    headBranchRaw,
    headShaRaw,
    statusOut,
    unstagedNumstatOut,
    stagedNumstatOut,
    branchOut,
    licenseInfo
  ] = await Promise.all([
    runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], signal).catch(() =>
      runGit(root, ['symbolic-ref', '--short', 'HEAD'], signal).catch(() => 'HEAD')
    ),
    runGit(root, ['rev-parse', 'HEAD'], signal).catch(() => ''),
    runGit(root, ['-c', 'core.quotepath=false', '--no-optional-locks', 'status', '--porcelain', '-uall'], signal),
    runGit(root, ['--no-optional-locks', 'diff', '--numstat'], signal).catch(() => ''),
    runGit(root, ['--no-optional-locks', 'diff', '--cached', '--numstat'], signal).catch(() => ''),
    runGit(root, ['for-each-ref', '--format=%(refname:short)|%(objectname)|%(HEAD)', 'refs/heads'], signal),
    detectRepoLicense(root)
  ]);
  throwIfAborted(signal);

  const hasHeadCommit = headShaRaw.length > 0;
  const headBranch = headBranchRaw || 'HEAD';
  const headSha = hasHeadCommit ? headShaRaw : '0000000000000000000000000000000000000000';

  const unstagedStats = parseNumstatOutput(unstagedNumstatOut);
  const stagedStats = parseNumstatOutput(stagedNumstatOut);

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

  if (options.rev && options.rev.startsWith('-')) {
    throw new DiffLoadError(`Invalid revision "${options.rev}": revisions must not start with "-"`);
  }

  const [
    logOut,
    batchedPatchesOut,
    stagedFiles,
    unstagedTrackedFiles,
    untrackedDiffFiles,
    prRangeFiles,
    checkResults
  ] = await Promise.all([
    hasHeadCommit ? runGit(root, ['log', '-n', String(logLimit), `--format=${logFormat}`], signal) : Promise.resolve(''),
    needCommitPatches
      ? runGitStreaming(
          root,
          ['log', '-n', '5', '-p', '--cc', '--unified=3', `--format=${COMMIT_PATCH_MARKER}%H`],
          maxDiffBytes,
          signal
        )
      : Promise.resolve(''),
    options.stagedOnly || (loadWorkingDiffs && hasStaged)
      ? runGitStreaming(
          root,
          ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff'],
          maxDiffBytes,
          signal
        ).then((raw) => parseUnifiedDiff(raw))
      : Promise.resolve([] as DiffFile[]),
    loadWorkingDiffs && hasUnstagedTracked
      ? runGitStreaming(
          root,
          ['diff', '--unified=3', '--no-color', '--no-ext-diff'],
          maxDiffBytes,
          signal
        ).then((raw) => parseUnifiedDiff(raw))
      : Promise.resolve([] as DiffFile[]),
    loadWorkingDiffs && untrackedEntries.length > 0
      ? Promise.all(untrackedEntries.map((entry) => buildUntrackedDiffFile(root, entry.path)))
      : Promise.resolve([] as DiffFile[]),
    options.base || options.head
      ? loadBranchRangeDiff(root, options.base ?? defaultBranch, options.head ?? 'HEAD', maxDiffBytes, signal)
      : Promise.resolve(undefined),
    options.runChecks ? runPrGateChecks(root, checkTimeoutMs) : Promise.resolve(undefined)
  ]);
  throwIfAborted(signal);

  const unstagedFiles: DiffFile[] = [...unstagedTrackedFiles, ...untrackedDiffFiles];
  const stagedByPath = new Map(stagedFiles.map((f) => [f.path, f]));
  const unstagedByPath = new Map(unstagedFiles.map((f) => [f.path, f]));

  const workingTree: WorkingTreeEntry[] = rawWorkingTree.map((entry) => {
    const stagedDiff = stagedByPath.get(entry.path);
    const unstagedDiff = unstagedByPath.get(entry.path);
    const stagedStat = stagedStats.get(entry.path);
    const unstagedStat = unstagedStats.get(entry.path);
    const stagedAdditions = stagedDiff?.additions ?? stagedStat?.additions ?? 0;
    const stagedDeletions = stagedDiff?.deletions ?? stagedStat?.deletions ?? 0;
    const unstagedAdditions = unstagedDiff?.additions ?? unstagedStat?.additions ?? 0;
    const unstagedDeletions = unstagedDiff?.deletions ?? unstagedStat?.deletions ?? 0;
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
        const sha = line.split('\x1f')[0];
        const rawPatch = index < 5 ? (patchBySha.get(sha) ?? '') : '';
        return parseCommitMetadataLine(line, rawPatch);
      })
    : [];

  let requestedRev: { rev: string; sha: string } | undefined;
  if (options.rev && hasHeadCommit && needCommitPatches) {
    let resolvedSha: string;
    try {
      resolvedSha = await runGit(root, ['rev-parse', '--verify', `${options.rev}^{commit}`]);
    } catch (err) {
      throw new DiffLoadError(
        `Invalid revision "${options.rev}": ${err instanceof Error ? err.message : String(err)}`
      );
    }

    requestedRev = { rev: options.rev, sha: resolvedSha };
    const existingIdx = commits.findIndex((c) => c.sha === resolvedSha);
    const alreadyPatched = existingIdx !== -1 && existingIdx < 5;

    if (!alreadyPatched) {
      const [rawPatch, metaLine] = await Promise.all([
        runGitStreaming(
          root,
          ['show', '--format=', '-p', '--cc', '--unified=3', resolvedSha],
          maxDiffBytes
        ),
        existingIdx === -1
          ? runGit(root, ['show', '-s', `--format=${logFormat}`, resolvedSha])
          : Promise.resolve('')
      ]);

      if (existingIdx !== -1) {
        const files = parseUnifiedDiff(rawPatch);
        commits[existingIdx] = {
          ...commits[existingIdx],
          files,
          totalAdditions: files.reduce((s, f) => s + f.additions, 0),
          totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
        };
      } else if (metaLine) {
        commits.push(parseCommitMetadataLine(metaLine, rawPatch));
      }
    }
  }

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
    prRangeFiles,
    requestedRev,
    checkResults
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
      throwIfAborted(options.signal);
      if (options.demo) {
        return DEMO_REPOS[0];
      }

      if (options.signal) {
        return loader(options);
      }

      const keyInfo = await computeSnapshotCacheKey(options.repoPath);
      if (!keyInfo) {
        return loader(options);
      }

      const scopeSuffix = `\0${options.stagedOnly ? 'staged' : ''}\0${options.base ?? ''}\0${options.head ?? ''}\0${options.rev ?? ''}\0${options.limit ?? ''}\0${options.runChecks ? 'checks' : ''}`;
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

    async invalidate(repoPath?: string): Promise<void> {
      const locations = await findGitLocations(repoPath ?? process.cwd());
      if (!locations) {
        cache.clear();
        inFlight.clear();
        return;
      }
      const { repoRoot } = locations;
      for (const [entryKey, entry] of cache) {
        if (entry.repoRoot === repoRoot) {
          cache.delete(entryKey);
        }
      }
      for (const key of inFlight.keys()) {
        if (key.startsWith(`${repoRoot}\0`)) {
          inFlight.delete(key);
        }
      }
    },
    clear(): void {
      cache.clear();
      inFlight.clear();
    }
  };
}
