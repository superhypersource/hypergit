import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { parseUnifiedDiff } from '../src/core/engine.js';
import type { BranchRef, CommitNode, RepoSnapshot, WorkingTreeEntry } from '../src/core/types.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trimEnd();
}

export function loadRepoSnapshot(options: { repoPath?: string; demo?: boolean }): RepoSnapshot {
  if (options.demo) {
    return DEMO_REPOS[0];
  }

  const targetDir = options.repoPath ?? process.cwd();

  try {
    const root = runGit(targetDir, ['rev-parse', '--show-toplevel']);
    const repoName = basename(root);
    const headBranch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD';
    const headSha = runGit(root, ['rev-parse', 'HEAD']);

    const statusOut = runGit(root, ['status', '--porcelain']);
    const workingTree: WorkingTreeEntry[] = statusOut
      ? statusOut.split(/\r?\n/).filter(Boolean).map((line) => {
          const code = line.slice(0, 2);
          const filePath = line.slice(3).trim();
          const status: WorkingTreeEntry['status'] =
            code.startsWith('?') ? 'untracked' : code[0] !== ' ' ? 'staged' : 'modified';
          return { path: filePath, status, additions: 0, deletions: 0 };
        })
      : [];

    const branchOut = runGit(root, ['for-each-ref', '--format=%(refname:short)|%(objectname)|%(HEAD)', 'refs/heads']);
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

    const logFormat = '%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%s%x1f%D';
    const logOut = runGit(root, ['log', '-n', '12', `--format=${logFormat}`]);
    const commits: CommitNode[] = logOut
      ? logOut.split(/\r?\n/).filter(Boolean).map((line, index) => {
          const [sha, parentsRaw, author, email, timestamp, relativeTime, subject, refsRaw] = line.split('\x1f');
          const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [];
          const refs = refsRaw
            ? refsRaw.split(',').map((r) => r.trim()).filter(Boolean)
            : [];
          let rawPatch = '';
          if (index < 5) {
            try {
              rawPatch = runGit(root, ['show', '--format=', '--unified=3', sha]);
            } catch {
              rawPatch = '';
            }
          }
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
      commits: commits.length > 0 ? commits : DEMO_REPOS[0].commits,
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
  } catch {
    return DEMO_REPOS[0];
  }
}
