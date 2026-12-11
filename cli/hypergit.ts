#!/usr/bin/env node
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { startMcpServer } from '../mcp/server.js';
import { startBridgeServer } from './bridgeServer.js';
import { loadRepoSnapshot } from './gitLoader.js';
import { commitChanges, stageFiles, unstageFiles } from './gitMutations.js';

function printHelp(): void {
  process.stdout.write(`hypergit — superhypersource Hyper Open-Source Git CLI & MCP Server (AGPLv3)

Usage:
  hypergit <command> [options]

Commands:
  inspect       Inspect repository branches, HEAD, and working tree
  diff [rev]    Show structured diff for a commit or ref
  graph         Render DAG branch/commit graph
  pr-review     Run PR risk analysis and automated gates
  secret-check  Run secret & Shannon entropy check on changes
  stage         Stage file(s) or all changes (--all) into the Git index
  unstage       Unstage file(s) or all staged changes (--all) from the Git index
  commit        Create a Git commit (-m <subject> [--body <body>] [--amend])
  mcp           Start stdio JSON-RPC 2.0 MCP server
  bridge        Start local HTTP bridge for browser workbench live Git access

Options:
  --repo <path>   Target local Git repository (defaults to cwd or demo fallback)
  --port <n>      Port for bridge server (default: 7420)
  --demo          Force clean-room superhypersource/hypergit demo repository
  --file <path>   Filter diff to matching file path
  --limit <n>     Limit graph rows
  --base <ref>    Base Git ref for pr-review diff range
  --head <ref>    Head Git ref for pr-review diff range
  --staged        Check staged delta only
  --all, -A       Stage or unstage all working tree files
  -m, --message   Commit subject line (required for commit)
  --body <text>   Optional commit body text
  --amend         Amend the previous commit
  --json          Emit structured JSON output
  --tui           Emit TUI terminal view (default)
  --help, -h      Show help
`);
}

function getFlagValue(args: string[], ...flags: string[]): string | undefined {
  for (const flag of flags) {
    const idx = args.indexOf(flag);
    if (idx !== -1 && idx + 1 < args.length) {
      return args[idx + 1];
    }
  }
  return undefined;
}

const VALUE_FLAGS = new Set([
  '--repo',
  '--port',
  '--file',
  '--limit',
  '--base',
  '--head',
  '-m',
  '--message',
  '--body'
]);

function getPositionalArgs(args: string[]): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith('-')) {
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printHelp();
    return;
  }

  const demo = argv.includes('--demo');
  const repoPath = getFlagValue(argv, '--repo');
  const jsonMode = argv.includes('--json');

  if (subcommand === 'mcp') {
    startMcpServer({ repoPath, demo });
    return;
  }

  if (subcommand === 'bridge') {
    const port = Number(getFlagValue(argv, '--port') ?? '7420') || 7420;
    startBridgeServer({ repoPath, demo, port });
    return;
  }

  if (subcommand === 'stage' || subcommand === 'unstage') {
    const rest = argv.slice(1);
    const all = rest.includes('--all') || rest.includes('-A');
    const paths = getPositionalArgs(rest);
    const result =
      subcommand === 'stage'
        ? await stageFiles({ repoPath, paths, all })
        : await unstageFiles({ repoPath, paths, all });
    const snapshot = await loadRepoSnapshot({ repoPath });
    if (jsonMode) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, command: subcommand, ...result, dirtyCount: snapshot.dirtyCount, workingTree: snapshot.workingTree }, null, 2)}\n`
      );
    } else {
      const targetDesc = all ? 'all files' : paths.join(', ');
      process.stdout.write(
        `hypergit ${subcommand}: ${targetDesc} (dirty: ${snapshot.dirtyCount})\n`
      );
    }
    return;
  }

  if (subcommand === 'commit') {
    const rest = argv.slice(1);
    const subject = getFlagValue(rest, '-m', '--message') ?? '';
    const body = getFlagValue(rest, '--body');
    const amend = rest.includes('--amend');
    const result = await commitChanges({ repoPath, subject, body, amend });
    const snapshot = await loadRepoSnapshot({ repoPath });
    if (jsonMode) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, command: 'commit', ...result, headBranch: snapshot.headBranch, dirtyCount: snapshot.dirtyCount }, null, 2)}\n`
      );
    } else {
      process.stdout.write(
        `[${snapshot.headBranch} ${result.shortSha}] ${result.subject}\n`
      );
    }
    return;
  }

  const actionMap: Record<string, HyperActionName> = {
    inspect: 'inspect_repo',
    diff: 'visual_diff',
    graph: 'branch_graph',
    'pr-review': 'pr_review',
    'secret-check': 'secret_check'
  };

  const action = actionMap[subcommand];
  if (!action) {
    process.stderr.write(`Unknown hypergit command: ${subcommand}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  const positionalRev = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
  const limitRaw = getFlagValue(argv, '--limit');
  const params: ActionParams = {
    rev: positionalRev,
    file: getFlagValue(argv, '--file'),
    limit: limitRaw ? Number(limitRaw) : undefined,
    base: getFlagValue(argv, '--base'),
    head: getFlagValue(argv, '--head'),
    stagedOnly: argv.includes('--staged')
  };

  const snapshot = await loadRepoSnapshot({
    repoPath,
    demo,
    stagedOnly: params.stagedOnly,
    base: params.base,
    head: params.head
  });
  const result = executeHyperAction(snapshot, action, params);

  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.tuiText}\n`);
  }

  if (action === 'secret_check') {
    const report = result.data as { passed?: boolean };
    if (report.passed === false) {
      process.exitCode = 1;
    }
  } else if (action === 'pr_review') {
    const report = result.data as {
      mergeable?: boolean;
      gates?: Array<{ status: string }>;
    };
    const hasFailedGate = report.gates?.some((g) => g.status === 'fail') ?? false;
    if (report.mergeable === false || hasFailedGate) {
      process.exitCode = 1;
    }
  }
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`hypergit error: ${message}\n`);
  process.exitCode = 1;
});
