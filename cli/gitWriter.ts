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
  RemoteSyncActionResult,
  RemoteSyncOperation,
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
}

export interface WriteExecutionOutcome {
  ok: boolean;
  mutated: boolean;
  actionResult: HyperActionResult;
}

const DEFAULT_REMOTE_GIT_TIMEOUT_MS = 30_000;

const EMPTY_SECRET_REPORT: SecretScanReport = {
  scannedFiles: 0,
  scannedLines: 0,
  passed: true,
  criticalCount: 0,
  highCount: 0,
  warnCount: 0,
  findings: []
};

function resolveRemoteTimeoutMs(): number {
  const envVal = process.env.HYPERGIT_REMOTE_TIMEOUT_MS ?? process.env.HYPERGIT_GIT_TIMEOUT_MS;
  if (envVal) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_REMOTE_GIT_TIMEOUT_MS;
}

export function validateRemoteName(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new GitWriteValidationError('Remote name must be a non-empty string.');
  }
  const name = rawName.trim();
  if (!name) {
    throw new GitWriteValidationError('Remote name must not be empty.');
  }
  if (name.startsWith('-')) {
    throw new GitWriteValidationError(
      `Invalid remote name "${name}": remote names must not start with "-".`
    );
  }
  if (name.includes('\0') || /\s/.test(name)) {
    throw new GitWriteValidationError(
      `Invalid remote name "${name}": remote names must not contain whitespace or NUL bytes.`
    );
  }
  return name;
}

function formatRemoteSyncError(
  operation: RemoteSyncOperation,
  remote: string,
  rawMessage: string
): string {
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('could not read username') ||
    lower.includes('terminal prompts disabled') ||
    lower.includes('authentication failed') ||
    lower.includes('permission denied') ||
    lower.includes('host key verification failed') ||
    lower.includes('could not read password')
  ) {
    return (
      `Remote ${operation} against "${remote}" failed due to non-interactive authentication. ` +
      `Configure your Git credential helper or SSH key in a terminal and retry. (${rawMessage})`
    );
  }
  if (lower.includes('timed out')) {
    return (
      `Remote ${operation} against "${remote}" timed out. Check network connectivity or credentials and retry. (${rawMessage})`
    );
  }
  if (
    operation === 'pull' &&
    (lower.includes('not possible to fast-forward') ||
      lower.includes('divergent branches') ||
      lower.includes('cannot fast-forward'))
  ) {
    return (
      `Pull refused: local branch has diverged from "${remote}" and cannot fast-forward (--ff-only). ` +
      `Fetch updates and reconcile (merge or rebase) in your terminal before pulling again.`
    );
  }
  if (
    operation === 'push' &&
    (lower.includes('non-fast-forward') ||
      lower.includes('fetch first') ||
      lower.includes('[rejected]'))
  ) {
    return (
      `Push rejected by "${remote}" because the remote branch has newer commits. ` +
      `Pull remote changes first, then push again.`
    );
  }
  return rawMessage;
}

async function resolveTargetRemote(
  repoRoot: string,
  operation: RemoteSyncOperation,
  headBranch: string,
  explicitRemote?: string
): Promise<string> {
  const remotesOut = await runGit(repoRoot, ['remote']).catch(() => '');
  const configuredRemotes = remotesOut
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);

  if (explicitRemote !== undefined) {
    const validated = validateRemoteName(explicitRemote);
    if (configuredRemotes.length > 0 && !configuredRemotes.includes(validated)) {
      throw new GitWriteValidationError(
        `Remote "${validated}" is not configured in this repository (available: ${configuredRemotes.join(', ')}).`
      );
    }
    if (configuredRemotes.length === 0) {
      throw new GitWriteValidationError(
        `Remote "${validated}" is not configured in this repository. Add a remote first with "git remote add ${validated} <url>".`
      );
    }
    return validated;
  }

  if (headBranch && headBranch !== 'HEAD') {
    const trackedRemote = await runGit(repoRoot, ['config', '--get', `branch.${headBranch}.remote`])
      .then((v) => v.trim())
      .catch(() => '');
    if (trackedRemote && configuredRemotes.includes(trackedRemote)) {
      return trackedRemote;
    }
  }

  if (configuredRemotes.includes('origin')) {
    return 'origin';
  }
  if (configuredRemotes.length === 1) {
    return configuredRemotes[0];
  }
  if (configuredRemotes.length === 0) {
    throw new GitWriteValidationError(
      `No Git remote is configured for this repository. Add one with "git remote add origin <url>" before running ${operation}.`
    );
  }
  throw new GitWriteValidationError(
    `Multiple remotes configured (${configuredRemotes.join(', ')}) and no upstream remote is set for "${headBranch}". Specify --remote <name>.`
  );
}

async function resolveCanonicalRepoRoot(repoPath?: string): Promise<string> {
  const targetDir = repoPath ?? process.cwd();
  let root: string;
  try {
    root = await runGit(targetDir, ['rev-parse', '--show-toplevel']);
  } catch {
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

export async function validateBranchName(repoRoot: string, rawName: string): Promise<string> {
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
    await runGit(repoRoot, ['check-ref-format', '--branch', name]);
  } catch {
    throw new GitWriteValidationError(`Invalid Git branch name "${name}".`);
  }

  return name;
}

async function validateStartPoint(repoRoot: string, rawRef: string): Promise<string> {
  const ref = rawRef.trim();
  if (!ref || ref.startsWith('-') || ref.includes('\0') || /\s/.test(ref)) {
    throw new GitWriteValidationError(`Invalid startPoint "${rawRef}".`);
  }
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
  } catch {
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

  if (action === 'fetch' || action === 'pull' || action === 'push') {
    const activeBranch = snapshot.branches.find((b) => b.isHead) ?? snapshot.branches[0];
    return {
      ok: false,
      operation: action,
      remote: params.remote ?? 'origin',
      branch: params.branch ?? snapshot.headBranch,
      upstream: activeBranch?.upstream,
      setUpstream: params.setUpstream,
      ahead: activeBranch?.ahead,
      behind: activeBranch?.behind,
      headBranch: snapshot.headBranch,
      headSha: snapshot.headSha,
      branches: snapshot.branches,
      summary: '',
      message: errorMessage,
      error: errorMessage
    } satisfies RemoteSyncActionResult;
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
  snapshotLoader?: SnapshotLoader
): Promise<RepoSnapshot> {
  if (snapshotLoader) {
    return snapshotLoader.load({ repoPath, demo: false });
  }
  return loadRepoSnapshot({ repoPath, demo: false });
}

export async function executeGitWriteAction(
  action: HyperWriteActionName,
  params: ActionParams,
  options: ExecuteWriteActionOptions = {}
): Promise<WriteExecutionOutcome> {
  if (options.demo) {
    const demoSnapshot = await loadRepoSnapshot({ demo: true });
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
    repoRoot = await resolveCanonicalRepoRoot(options.repoPath);
  } catch (err) {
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
    if (action === 'stage') {
      const paths = params.all ? [] : await validateRepoPaths(repoRoot, params.paths ?? []);
      if (params.all) {
        await runGit(repoRoot, ['add', '-A']);
      } else {
        await runGit(repoRoot, ['add', '--', ...paths]);
      }

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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
      const hasHead = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])
        .then(() => true)
        .catch(() => false);

      if (params.all) {
        if (hasHead) {
          await runGit(repoRoot, ['reset', '-q', 'HEAD', '--', '.']);
        } else {
          await runGit(repoRoot, ['rm', '--cached', '-r', '--ignore-unmatch', '--', '.']);
        }
      } else if (hasHead) {
        await runGit(repoRoot, ['reset', '-q', 'HEAD', '--', ...paths]);
      } else {
        await runGit(repoRoot, ['rm', '--cached', '-r', '--ignore-unmatch', '--', ...paths]);
      }

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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

      const stagedNamesOut = await runGit(repoRoot, ['diff', '--cached', '--name-only']);
      const stagedNames = stagedNamesOut.split(/\r?\n/).filter(Boolean);
      if (stagedNames.length === 0) {
        const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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
        maxDiffBytes
      );
      const stagedDiffFiles = parseUnifiedDiff(rawStagedDiff);
      const secretReport = analyzeSecretRisk(stagedDiffFiles);

      if (!secretReport.passed) {
        const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
        const err = `Commit blocked by pre-commit secret scan: ${secretReport.criticalCount} critical, ${secretReport.highCount} high-severity finding(s).`;
        const writeResult = makeRejectedResult('commit', params, snapshot, err, secretReport);
        return {
          ok: false,
          mutated: false,
          actionResult: executeHyperAction(snapshot, 'commit', { ...params, writeResult })
        };
      }

      await runGit(repoRoot, ['commit', '-m', commitMessage]);

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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

    if (action === 'fetch' || action === 'pull' || action === 'push') {
      if (params.force) {
        throw new GitWriteValidationError(
          'Force-push flags (--force, -f, --force-with-lease) are rejected by default to prevent destructive remote history rewrites.'
        );
      }

      const headBranchRaw = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(
        () => 'HEAD'
      );
      const headBranch = headBranchRaw.trim() || 'HEAD';
      const remote = await resolveTargetRemote(repoRoot, action, headBranch, params.remote);
      const validatedBranch =
        params.branch !== undefined ? await validateBranchName(repoRoot, params.branch) : undefined;
      const upstreamRef =
        headBranch !== 'HEAD'
          ? await runGit(repoRoot, [
              'rev-parse',
              '--abbrev-ref',
              '--symbolic-full-name',
              '@{upstream}'
            ])
              .then((v) => v.trim())
              .catch(() => '')
          : '';

      const remoteGitOptions = {
        timeoutMs: resolveRemoteTimeoutMs(),
        env: {
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never'
        }
      };

      let gitArgs: string[];
      if (action === 'fetch') {
        gitArgs = ['fetch'];
        if (params.prune) gitArgs.push('--prune');
        if (params.tags) gitArgs.push('--tags');
        gitArgs.push(remote);
        if (validatedBranch) gitArgs.push(validatedBranch);
      } else if (action === 'pull') {
        const ffOnly = params.ffOnly ?? true;
        gitArgs = ['pull'];
        if (ffOnly) gitArgs.push('--ff-only');
        if (validatedBranch) {
          gitArgs.push(remote, validatedBranch);
        } else if (upstreamRef) {
          if (params.remote) {
            gitArgs.push(remote);
          }
        } else {
          throw new GitWriteValidationError(
            `Branch "${headBranch}" has no upstream tracking branch. Specify a branch to pull or publish "${headBranch}" first.`
          );
        }
      } else {
        // push
        const targetBranch = validatedBranch ?? (headBranch !== 'HEAD' ? headBranch : undefined);
        if (!targetBranch) {
          throw new GitWriteValidationError(
            'Cannot push from a detached HEAD without specifying a branch name.'
          );
        }
        gitArgs = ['push'];
        if (params.setUpstream) {
          gitArgs.push('--set-upstream', remote, targetBranch);
        } else if (upstreamRef) {
          gitArgs.push(remote, targetBranch);
        } else if (params.remote || params.branch) {
          gitArgs.push(remote, targetBranch);
        } else {
          throw new GitWriteValidationError(
            `Branch "${targetBranch}" has no upstream branch. Run with --set-upstream (-u) or click "Publish branch" to publish it to "${remote}".`
          );
        }
      }

      let rawOutput: string;
      try {
        rawOutput = await runGit(repoRoot, gitArgs, remoteGitOptions);
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        throw new Error(formatRemoteSyncError(action, remote, rawErr));
      }

      await options.snapshotLoader?.invalidate?.(repoRoot);
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
      const activeBranch = snapshot.branches.find((b) => b.isHead) ?? snapshot.branches[0];
      const summary = rawOutput.trim();
      const targetLabel = validatedBranch ?? snapshot.headBranch;
      const message =
        action === 'fetch'
          ? `Fetched from "${remote}"${validatedBranch ? ` (${validatedBranch})` : ''}.`
          : action === 'pull'
            ? `Pulled latest fast-forward commits on "${snapshot.headBranch}" from "${remote}".`
            : params.setUpstream
              ? `Published "${targetLabel}" to "${remote}" and set upstream tracking.`
              : `Pushed "${targetLabel}" to "${remote}".`;

      const writeResult: RemoteSyncActionResult = {
        ok: true,
        operation: action,
        remote,
        branch: targetLabel,
        upstream: activeBranch?.upstream,
        setUpstream: action === 'push' ? Boolean(params.setUpstream) : undefined,
        ahead: activeBranch?.ahead,
        behind: activeBranch?.behind,
        headBranch: snapshot.headBranch,
        headSha: snapshot.headSha,
        branches: snapshot.branches,
        summary,
        message
      };
      return {
        ok: true,
        mutated: true,
        actionResult: executeHyperAction(snapshot, action, {
          ...params,
          remote,
          branch: validatedBranch,
          writeResult
        })
      };
    }

    // branch action
    const operation: BranchOperation =
      params.branchOperation ?? (params.branchName ? 'create' : 'list');

    if (operation === 'list') {
      const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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

    const branchName = await validateBranchName(repoRoot, params.branchName ?? '');

    if (operation === 'create') {
      const startPoint = params.startPoint
        ? await validateStartPoint(repoRoot, params.startPoint)
        : undefined;
      if (params.checkout) {
        const args = ['checkout', '-b', branchName];
        if (startPoint) args.push(startPoint);
        await runGit(repoRoot, args);
      } else {
        const args = ['branch', branchName];
        if (startPoint) args.push(startPoint);
        await runGit(repoRoot, args);
      }
    } else if (operation === 'checkout') {
      try {
        await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
      } catch {
        throw new GitWriteValidationError(`Local branch "${branchName}" does not exist.`);
      }
      await runGit(repoRoot, ['checkout', branchName]);
    } else if (operation === 'delete') {
      // Safe delete only (-d); never force-delete (-D).
      await runGit(repoRoot, ['branch', '-d', branchName]);
    } else {
      throw new GitWriteValidationError(`Unsupported branch operation: "${String(operation)}".`);
    }

    await options.snapshotLoader?.invalidate?.(repoRoot);
    const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader);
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
    const message = err instanceof Error ? err.message : String(err);
    const snapshot = await loadFreshSnapshot(repoRoot, options.snapshotLoader).catch(() =>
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
