import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { analyzeSecretRisk, executeHyperAction, parseUnifiedDiff } from '../src/core/engine.js';
import type {
  ActionParams,
  BranchActionResult,
  BranchOperation,
  CommitActionResult,
  HyperActionResult,
  HyperWriteActionName,
  RepoSnapshot,
  SecretScanReport,
  StageActionResult,
  WriteActionResult
} from '../src/core/types.js';
import {
  loadRepoSnapshot,
  resolveMaxDiffBytes,
  runGit,
  runGitStreaming,
  type SnapshotLoader
} from './gitLoader.js';

export class GitWriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitWriteValidationError';
  }
}

export interface ExecuteWriteActionOptions {
  repoPath?: string;
  demo?: boolean;
  snapshotLoader?: SnapshotLoader;
  signal?: AbortSignal;
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Git write action aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
}

export interface WriteExecutionOutcome {
  ok: boolean;
  mutated: boolean;
  actionResult: HyperActionResult;
}

const EMPTY_SECRET_REPORT: SecretScanReport = {
  scannedFiles: 0,
  scannedLines: 0,
  passed: true,
  criticalCount: 0,
  highCount: 0,
  warnCount: 0,
  findings: []
};

async function resolveCanonicalRepoRoot(repoPath?: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  const targetDir = repoPath ?? process.cwd();
  let root: string;
  try {
    root = await runGit(targetDir, ['rev-parse', '--show-toplevel'], { signal });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw new GitWriteValidationError(`Not a Git repository: ${targetDir}`);
  }
  try {
    return await realpath(root);
  } catch {
    return resolve(root);
  }
}

export async function validateRepoPaths(repoRoot: string, rawPaths: string[]): Promise<string[]> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new GitWriteValidationError('At least one file path (or all=true) is required.');
  }

  const canonicalRoot = await realpath(repoRoot).catch(() => resolve(repoRoot));
  const validated: string[] = [];

  for (const raw of rawPaths) {
    if (typeof raw !== 'string') {
      throw new GitWriteValidationError('Every file path must be a non-empty string.');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new GitWriteValidationError('File paths must not be empty.');
    }
    if (trimmed.includes('\0')) {
      throw new GitWriteValidationError('File paths must not contain NUL bytes.');
    }
    if (trimmed.startsWith('-')) {
      throw new GitWriteValidationError(`Invalid path "${trimmed}": paths must not start with "-".`);
    }

    const resolvedTarget = resolve(canonicalRoot, trimmed);
    const rel = relative(canonicalRoot, resolvedTarget);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new GitWriteValidationError(
        `Invalid path "${trimmed}": path escapes repository root.`
      );
    }

    try {
      const realTarget = await realpath(resolvedTarget);
      const realRel = relative(canonicalRoot, realTarget);
      if (realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new GitWriteValidationError(
          `Invalid path "${trimmed}": symlink target escapes repository root.`
        );
      }
    } catch (err) {
      if (err instanceof GitWriteValidationError) {
        throw err;
      }
      // File may be deleted from working tree (valid for staging deletions or unstaging).
    }

    validated.push(rel === '' ? '.' : rel);
  }

  return validated;
}

export async function validateBranchName(
  repoRoot: string,
  rawName: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  if (typeof rawName !== 'string') {
    throw new GitWriteValidationError('Branch name must be a non-empty string.');
  }
  const name = rawName.trim();
  if (!name) {
    throw new GitWriteValidationError('Branch name must not be empty.');
  }
  if (name.startsWith('-')) {
    throw new GitWriteValidationError(
      `Invalid branch name "${name}": branch names must not start with "-".`
    );
  }
  if (
    name.includes('\0') ||
    /\s/.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    /[~^:?*[\]\\]/.test(name) ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name === '@'
  ) {
    throw new GitWriteValidationError(`Invalid branch name "${name}".`);
  }

  try {
    await runGit(repoRoot, ['check-ref-format', '--branch', name], { signal });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw new GitWriteValidationError(`Invalid Git branch name "${name}".`);
  }

  return name;
}

async function validateStartPoint(
  repoRoot: string,
  rawRef: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const ref = rawRef.trim();
  if (!ref || ref.startsWith('-') || ref.includes('\0') || /\s/.test(ref)) {
    throw new GitWriteValidationError(`Invalid startPoint "${rawRef}".`);
  }
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { signal });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw new GitWriteValidationError(`Invalid startPoint "${ref}": ref does not resolve to a commit.`);
  }
  return ref;
}

function buildRejectedSnapshot(repoPath?: string): RepoSnapshot {
  const name = repoPath ? repoPath.split(/[\\/]/).filter(Boolean).pop() ?? 'repo' : 'repo';
  return {
    id: name,
    org: 'local',
    name,
    fullName: `local/${name}`,
    defaultBranch: 'main',
    headBranch: 'HEAD',
    headSha: '0000000000000000000000000000000000000000',
    license: 'UNKNOWN',
    dirtyCount: 0,
    workingTree: [],
    branches: [],
    commits: [],
    pr: {
      number: 1,
      title: 'Local repository',
      baseRef: 'main',
      headRef: 'HEAD',
      author: 'local',
      summary: '',
      comments: []
    }
  };
}

function makeRejectedResult(
  action: HyperWriteActionName,
  params: ActionParams,
  snapshot: RepoSnapshot,
  errorMessage: string,
  secretReport: SecretScanReport = EMPTY_SECRET_REPORT
): WriteActionResult {
  if (action === 'stage' || action === 'unstage') {
    return {
      ok: false,
      operation: action,
      paths: params.paths ?? [],
      all: params.all,
      stagedFiles: snapshot.workingTree.filter((w) => w.status === 'staged'),
      workingTree: snapshot.workingTree,
      message: errorMessage,
      error: errorMessage
    } satisfies StageActionResult;
  }

  if (action === 'commit') {
    return {
      ok: false,
      committed: false,
      branch: snapshot.headBranch,
      commitMessage: (params.message ?? '').trim(),
      secretReport,
      message: errorMessage,
      error: errorMessage
    } satisfies CommitActionResult;
  }

  const operation: BranchOperation =
    params.branchOperation ?? (params.branchName ? 'create' : 'list');
  return {
    ok: false,
    operation,
    branch: params.branchName,
    headBranch: snapshot.headBranch,
    headSha: snapshot.headSha,
    branches: snapshot.branches,
    message: errorMessage,
    error: errorMessage
  } satisfies BranchActionResult;
}

async function loadFreshSnapshot(
  repoPath: string | undefined,
  snapshotLoader?: SnapshotLoader,
  signal?: AbortSignal
): Promise<RepoSnapshot> {
  throwIfAborted(signal);
  if (snapshotLoader) {
    return snapshotLoader.load({ repoPath, demo: false, signal });
  }
  return loadRepoSnapshot({ repoPath, demo: false, signal });
}

export async function executeGitWriteAction(
  action: HyperWriteActionName,
  params: ActionParams,
  options: ExecuteWriteActionOptions = {}
): Promise<WriteExecutionOutcome> {
  const { signal } = options;
  throwIfAborted(signal);

  if (options.demo) {
    const demoSnapshot = await loadRepoSnapshot({ demo: true, signal });
    const err = `Write action "${action}" is rejected while demo mode is active.`;
    const writeResult = makeRejectedResult(action, params, demoSnapshot, err);
    return {
      ok: false,
      mutated: false,
      actionResult: executeHyperAction(demoSnapshot, action, { ...params, writeResult })
    };
  }

  let repoRoot: string;
  try {
    repoRoot = await resolveCanonicalRepoRoot(options.repoPath, signal);
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const fallbackSnapshot = buildRejectedSnapshot(options.repoPath);
    const writeResult = makeRejectedResult(action, params, fallbackSnapshot, message);
    return {
      ok: false,
      mutated: false,
      actionResult: executeHyperAction(fallbackSnapshot, action, { ...params, writeResult })
    };
  }

  try {
    throwIfAborted(signal);
    if (action === 'stage') {
      const paths = params.all ? [] : await validateRepoPaths(repoRoot, params.paths ?? []);
      throwIfAborted(signal);
      if (params.all) {
        await runGit(repoRoot, ['add', '-A'], { signal });
      } else {
        await runGit(repoRoot, ['add', '--', ...paths], { signal });
      }

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
      const stagedFiles = snapshot.workingTree.filter((w) => w.status === 'staged');
      const writeResult: StageActionResult = {
        ok: true,
        operation: 'stage',
        paths,
        all: Boolean(params.all),
        stagedFiles,
        workingTree: snapshot.workingTree,
        message: params.all
          ? `Staged all changes (${stagedFiles.length} staged file(s)).`
          : `Staged ${paths.length} path(s) (${stagedFiles.length} staged file(s) total).`
      };
      return {
        ok: true,
        mutated: true,
        actionResult: executeHyperAction(snapshot, 'stage', { ...params, writeResult })
      };
    }

    if (action === 'unstage') {
      const paths = params.all ? [] : await validateRepoPaths(repoRoot, params.paths ?? []);
      throwIfAborted(signal);
      const hasHead = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal })
        .then(() => true)
        .catch((err) => {
          if (isAbortError(err, signal)) throw err;
          return false;
        });

      if (params.all) {
        if (hasHead) {
          await runGit(repoRoot, ['reset', '-q', 'HEAD', '--', '.'], { signal });
        } else {
          await runGit(repoRoot, ['rm', '--cached', '-r', '--ignore-unmatch', '--', '.'], { signal });
        }
      } else if (hasHead) {
        await runGit(repoRoot, ['reset', '-q', 'HEAD', '--', ...paths], { signal });
      } else {
        await runGit(repoRoot, ['rm', '--cached', '-r', '--ignore-unmatch', '--', ...paths], { signal });
      }

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
      const stagedFiles = snapshot.workingTree.filter((w) => w.status === 'staged');
      const writeResult: StageActionResult = {
        ok: true,
        operation: 'unstage',
        paths,
        all: Boolean(params.all),
        stagedFiles,
        workingTree: snapshot.workingTree,
        message: params.all
          ? `Unstaged all changes (${stagedFiles.length} staged file(s) remaining).`
          : `Unstaged ${paths.length} path(s) (${stagedFiles.length} staged file(s) remaining).`
      };
      return {
        ok: true,
        mutated: true,
        actionResult: executeHyperAction(snapshot, 'unstage', { ...params, writeResult })
      };
    }

    if (action === 'commit') {
      const commitMessage = typeof params.message === 'string' ? params.message.trim() : '';
      if (!commitMessage) {
        throw new GitWriteValidationError('Commit message is required and must not be empty.');
      }

      const stagedNamesOut = await runGit(repoRoot, ['diff', '--cached', '--name-only'], { signal });
      const stagedNames = stagedNamesOut.split(/\r?\n/).filter(Boolean);
      if (stagedNames.length === 0) {
        const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
        const err = 'No staged changes to commit. Stage files before committing.';
        const writeResult = makeRejectedResult('commit', params, snapshot, err);
        return {
          ok: false,
          mutated: false,
          actionResult: executeHyperAction(snapshot, 'commit', { ...params, writeResult })
        };
      }

      const maxDiffBytes = resolveMaxDiffBytes();
      const rawStagedDiff = await runGitStreaming(
        repoRoot,
        ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff'],
        maxDiffBytes,
        { signal }
      );
      throwIfAborted(signal);
      const stagedDiffFiles = parseUnifiedDiff(rawStagedDiff);
      const secretReport = analyzeSecretRisk(stagedDiffFiles);

      if (!secretReport.passed) {
        const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
        const err = `Commit blocked by pre-commit secret scan: ${secretReport.criticalCount} critical, ${secretReport.highCount} high-severity finding(s).`;
        const writeResult = makeRejectedResult('commit', params, snapshot, err, secretReport);
        return {
          ok: false,
          mutated: false,
          actionResult: executeHyperAction(snapshot, 'commit', { ...params, writeResult })
        };
      }

      await runGit(repoRoot, ['commit', '-m', commitMessage], { signal });

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
      const writeResult: CommitActionResult = {
        ok: true,
        committed: true,
        sha: snapshot.headSha,
        shortSha: snapshot.headSha.slice(0, 7),
        branch: snapshot.headBranch,
        commitMessage,
        secretReport,
        message: `Created commit ${snapshot.headSha.slice(0, 7)} on ${snapshot.headBranch}.`
      };
      return {
        ok: true,
        mutated: true,
        actionResult: executeHyperAction(snapshot, 'commit', { ...params, writeResult })
      };
    }

    // branch action
    const operation: BranchOperation =
      params.branchOperation ?? (params.branchName ? 'create' : 'list');

    if (operation === 'list') {
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
      const writeResult: BranchActionResult = {
        ok: true,
        operation: 'list',
        headBranch: snapshot.headBranch,
        headSha: snapshot.headSha,
        branches: snapshot.branches,
        message: `Listed ${snapshot.branches.length} local branch(es).`
      };
      return {
        ok: true,
        mutated: false,
        actionResult: executeHyperAction(snapshot, 'branch', {
          ...params,
          branchOperation: 'list',
          writeResult
        })
      };
    }

    const branchName = await validateBranchName(repoRoot, params.branchName ?? '', signal);

    if (operation === 'create') {
      const startPoint = params.startPoint
        ? await validateStartPoint(repoRoot, params.startPoint, signal)
        : undefined;
      if (params.checkout) {
        const args = ['checkout', '-b', branchName];
        if (startPoint) args.push(startPoint);
        await runGit(repoRoot, args, { signal });
      } else {
        const args = ['branch', branchName];
        if (startPoint) args.push(startPoint);
        await runGit(repoRoot, args, { signal });
      }
    } else if (operation === 'checkout') {
      try {
        await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
          signal
        });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        throw new GitWriteValidationError(`Local branch "${branchName}" does not exist.`);
      }
      await runGit(repoRoot, ['checkout', branchName], { signal });
    } else if (operation === 'delete') {
      // Safe delete only (-d); never force-delete (-D).
      await runGit(repoRoot, ['branch', '-d', branchName], { signal });
    } else {
      throw new GitWriteValidationError(`Unsupported branch operation: "${String(operation)}".`);
    }

    await options.snapshotLoader?.invalidate?.(repoRoot);
    const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal);
    const actionVerb =
      operation === 'create'
        ? params.checkout
          ? `Created and checked out branch "${branchName}".`
          : `Created branch "${branchName}".`
        : operation === 'checkout'
          ? `Switched to branch "${branchName}".`
          : `Deleted branch "${branchName}".`;

    const writeResult: BranchActionResult = {
      ok: true,
      operation,
      branch: branchName,
      headBranch: snapshot.headBranch,
      headSha: snapshot.headSha,
      branches: snapshot.branches,
      message: actionVerb
    };
    return {
      ok: true,
      mutated: true,
      actionResult: executeHyperAction(snapshot, 'branch', {
        ...params,
        branchOperation: operation,
        branchName,
        writeResult
      })
    };
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader, signal).catch(() =>
      buildRejectedSnapshot(repoRoot)
    );
    const writeResult = makeRejectedResult(action, params, snapshot, message);
    return {
      ok: false,
      mutated: false,
      actionResult: executeHyperAction(snapshot, action, { ...params, writeResult })
    };
  }
}
