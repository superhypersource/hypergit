import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_MUTATION_MAX_BUFFER = 10 * 1024 * 1024;

export class GitMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitMutationError';
  }
}

async function runGitWrite(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MUTATION_MAX_BUFFER
    });
    return stdout.trimEnd();
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    const detail = e.stderr?.trim() || e.message || String(err);
    throw new GitMutationError(`git ${args[0]} failed: ${detail}`);
  }
}

export async function resolveRepoRoot(repoPath?: string): Promise<string> {
  const targetDir = repoPath ?? process.cwd();
  try {
    return await runGitWrite(targetDir, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new GitMutationError(`Not a Git repository: ${targetDir}`);
  }
}

function validateRepoRelativePath(repoRoot: string, filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new GitMutationError('File path must not be empty.');
  }
  if (trimmed.includes('\0')) {
    throw new GitMutationError('File path contains invalid NUL byte.');
  }
  const resolved = resolve(repoRoot, trimmed);
  const rel = relative(repoRoot, resolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new GitMutationError(`Path escapes repository root: ${filePath}`);
  }
  return trimmed;
}

async function hasHeadCommit(repoRoot: string): Promise<boolean> {
  try {
    await runGitWrite(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export interface StageOptions {
  repoPath?: string;
  paths?: string[];
  all?: boolean;
}

export async function stageFiles(options: StageOptions): Promise<{ staged: string[] | 'all' }> {
  const root = await resolveRepoRoot(options.repoPath);
  if (options.all) {
    await runGitWrite(root, ['add', '-A']);
    return { staged: 'all' };
  }
  const paths = (options.paths ?? []).map((p) => validateRepoRelativePath(root, p));
  if (paths.length === 0) {
    throw new GitMutationError('Specify at least one file path or pass all=true to stage.');
  }
  await runGitWrite(root, ['add', '--', ...paths]);
  return { staged: paths };
}

export interface UnstageOptions {
  repoPath?: string;
  paths?: string[];
  all?: boolean;
}

export async function unstageFiles(options: UnstageOptions): Promise<{ unstaged: string[] | 'all' }> {
  const root = await resolveRepoRoot(options.repoPath);
  const hasHead = await hasHeadCommit(root);

  if (options.all) {
    if (hasHead) {
      await runGitWrite(root, ['reset', 'HEAD', '--']);
    } else {
      await runGitWrite(root, ['rm', '--cached', '-r', '--ignore-unmatch', '--', '.']);
    }
    return { unstaged: 'all' };
  }

  const paths = (options.paths ?? []).map((p) => validateRepoRelativePath(root, p));
  if (paths.length === 0) {
    throw new GitMutationError('Specify at least one file path or pass all=true to unstage.');
  }

  if (hasHead) {
    await runGitWrite(root, ['restore', '--staged', '--', ...paths]);
  } else {
    await runGitWrite(root, ['rm', '--cached', '--ignore-unmatch', '--', ...paths]);
  }
  return { unstaged: paths };
}

export async function discardFile(options: {
  repoPath?: string;
  path: string;
}): Promise<{ discarded: string; removedUntracked: boolean }> {
  const root = await resolveRepoRoot(options.repoPath);
  const safePath = validateRepoRelativePath(root, options.path);

  const statusLine = await runGitWrite(root, [
    '-c',
    'core.quotepath=false',
    '--no-optional-locks',
    'status',
    '--porcelain',
    '-uall',
    '--',
    safePath
  ]);

  if (!statusLine) {
    throw new GitMutationError(`No uncommitted changes found for: ${safePath}`);
  }

  const isUntracked = statusLine.startsWith('??');
  if (isUntracked) {
    const fullPath = resolve(root, safePath);
    await rm(fullPath, { recursive: true, force: true });
    return { discarded: safePath, removedUntracked: true };
  }

  await runGitWrite(root, ['restore', '--worktree', '--', safePath]);
  return { discarded: safePath, removedUntracked: false };
}

export interface CommitOptions {
  repoPath?: string;
  subject: string;
  body?: string;
  amend?: boolean;
}

export async function commitChanges(
  options: CommitOptions
): Promise<{ sha: string; shortSha: string; subject: string; amend: boolean }> {
  const root = await resolveRepoRoot(options.repoPath);
  const subject = options.subject.trim();
  if (!subject) {
    throw new GitMutationError('Commit subject is required.');
  }

  const body = options.body?.trim();
  const message = body ? `${subject}\n\n${body}` : subject;
  const args = ['commit'];
  if (options.amend) {
    args.push('--amend');
  }
  args.push('-m', message);

  await runGitWrite(root, args);
  const sha = await runGitWrite(root, ['rev-parse', 'HEAD']);
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    amend: Boolean(options.amend)
  };
}
