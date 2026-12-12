#!/usr/bin/env node
import { createServer } from 'node:http';
import { executeHyperAction } from '../src/core/engine.js';
import type {
  ActionParams,
  BranchOperation,
  HyperActionName,
  HyperWriteActionName,
  RepoSnapshot
} from '../src/core/types.js';
import { startMcpServer } from '../mcp/server.js';
import { createSnapshotLoader, loadRepoSnapshot } from './gitLoader.js';
import { executeGitWriteAction } from './gitWriter.js';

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
  stage         Stage file paths into the local Git index
  unstage       Unstage file paths from the local Git index
  commit        Run pre-commit secret scan and create a local Git commit
  branch        List, create, checkout, or safely delete (-d) local branches
  mcp           Start stdio JSON-RPC 2.0 MCP server
  bridge        Start local HTTP bridge for browser workbench live Git access

Options:
  --repo <path>      Target local Git repository (defaults to cwd or demo fallback)
  --port <n>         Port for bridge server (default: 7420)
  --demo             Force clean-room superhypersource/hypergit demo repository
  --file <path>      Filter diff to matching file path
  --limit <n>        Limit graph rows
  --base <ref>       Base Git ref for pr-review diff range
  --head <ref>       Head Git ref for pr-review diff range
  --staged           Check staged delta only
  --all, -A          Stage or unstage all changes
  --message, -m <m>  Commit message for hypergit commit
  --checkout, -b     Switch to branch (or create & checkout with branch <name>)
  --delete, -d <n>   Safely delete a merged local branch
  --from <ref>       Start point ref when creating a branch
  --json             Emit structured JSON output
  --tui              Emit TUI terminal view (default)
  --help, -h         Show help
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
  '--message',
  '-m',
  '--from',
  '--start-point',
  '--delete',
  '-d',
  '--checkout',
  '-b',
  '--create'
]);

const BOOLEAN_FLAGS = new Set(['--demo', '--staged', '--json', '--tui', '--all', '-A', '--help', '-h']);

function extractPositionalArgs(args: string[], valueFlags: Set<string> = VALUE_FLAGS): string[] {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      i++;
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (arg.startsWith('--')) {
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

function startBridgeServer(options: { repoPath?: string; demo?: boolean; port: number }): void {
  const snapshotLoader = createSnapshotLoader();
  const serializedSnapshots = new WeakMap<RepoSnapshot, string>();
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/api/snapshot') {
      void snapshotLoader
        .load({ repoPath: options.repoPath, demo: options.demo })
        .then((snapshot) => {
          let payload = serializedSnapshots.get(snapshot);
          if (payload === undefined) {
            payload = JSON.stringify(snapshot);
            serializedSnapshots.set(snapshot, payload);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(payload);
        })
        .catch((err: unknown) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error).message }));
        });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/action') {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        void (async () => {
          try {
            const parsed = JSON.parse(body || '{}') as {
              action?: HyperActionName;
              params?: ActionParams;
            };
            const action = parsed.action ?? 'inspect_repo';
            const params = parsed.params ?? {};

            if (
              action === 'stage' ||
              action === 'unstage' ||
              action === 'commit' ||
              action === 'branch'
            ) {
              const outcome = await executeGitWriteAction(action, params, {
                repoPath: options.repoPath,
                demo: options.demo,
                snapshotLoader
              });
              res.writeHead(outcome.ok ? 200 : 400, {
                'Content-Type': 'application/json; charset=utf-8'
              });
              res.end(JSON.stringify(outcome.actionResult));
              return;
            }

            const snapshot = await snapshotLoader.load({
              repoPath: options.repoPath,
              demo: options.demo,
              stagedOnly: params.stagedOnly,
              base: params.base,
              head: params.head,
              rev: params.rev,
              limit: params.limit,
              runChecks: action === 'pr_review'
            });
            const result = executeHyperAction(snapshot, action, params);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: (err as Error).message }));
          }
        })();
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.listen(options.port, '127.0.0.1', () => {
    process.stdout.write(
      `hypergit bridge listening on http://127.0.0.1:${options.port} (repo: ${options.repoPath ?? process.cwd()})\n`
    );
  });
}

function parseBranchCliParams(restArgs: string[]): ActionParams {
  const deleteTarget = getFlagValue(restArgs, '--delete', '-d');
  const createCheckoutTarget = getFlagValue(restArgs, '-b');
  const createTarget = getFlagValue(restArgs, '--create');
  const checkoutIdx = restArgs.indexOf('--checkout');
  const checkoutNext =
    checkoutIdx !== -1 && checkoutIdx + 1 < restArgs.length && !restArgs[checkoutIdx + 1].startsWith('-')
      ? restArgs[checkoutIdx + 1]
      : undefined;
  const startPoint = getFlagValue(restArgs, '--from', '--start-point');

  if (deleteTarget) {
    return { branchOperation: 'delete', branchName: deleteTarget };
  }
  if (createCheckoutTarget) {
    return {
      branchOperation: 'create',
      branchName: createCheckoutTarget,
      checkout: true,
      startPoint
    };
  }
  if (createTarget) {
    return {
      branchOperation: 'create',
      branchName: createTarget,
      checkout: checkoutIdx !== -1,
      startPoint
    };
  }
  if (checkoutIdx !== -1 && checkoutNext) {
    return { branchOperation: 'checkout', branchName: checkoutNext };
  }

  const branchValueFlags = new Set(['--repo', '--from', '--start-point', '--delete', '-d', '-b', '--create']);
  const positionals = extractPositionalArgs(restArgs, branchValueFlags);
  if (positionals.length > 0) {
    const operation: BranchOperation = checkoutIdx !== -1 ? 'checkout' : 'create';
    return {
      branchOperation: operation,
      branchName: positionals[0],
      startPoint
    };
  }

  return { branchOperation: 'list' };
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
  const emitJson = argv.includes('--json');

  if (subcommand === 'mcp') {
    startMcpServer({ repoPath, demo });
    return;
  }

  if (subcommand === 'bridge') {
    const port = Number(getFlagValue(argv, '--port') ?? '7420') || 7420;
    startBridgeServer({ repoPath, demo, port });
    return;
  }

  const writeActionMap: Record<string, HyperWriteActionName> = {
    stage: 'stage',
    unstage: 'unstage',
    commit: 'commit',
    branch: 'branch'
  };

  const writeAction = writeActionMap[subcommand];
  if (writeAction) {
    const restArgs = argv.slice(1);
    let params: ActionParams = {};

    if (writeAction === 'stage' || writeAction === 'unstage') {
      const all = restArgs.includes('--all') || restArgs.includes('-A');
      const stageValueFlags = new Set(['--repo']);
      const paths = extractPositionalArgs(restArgs, stageValueFlags);
      params = { paths, all };
    } else if (writeAction === 'commit') {
      params = { message: getFlagValue(restArgs, '--message', '-m') };
    } else if (writeAction === 'branch') {
      params = parseBranchCliParams(restArgs);
    }

    const outcome = await executeGitWriteAction(writeAction, params, { repoPath, demo });
    if (emitJson) {
      process.stdout.write(`${JSON.stringify(outcome.actionResult, null, 2)}\n`);
    } else {
      process.stdout.write(`${outcome.actionResult.tuiText}\n`);
    }
    if (!outcome.ok) {
      process.exitCode = 1;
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
    head: params.head,
    rev: params.rev,
    limit: params.limit,
    runChecks: action === 'pr_review'
  });
  const result = executeHyperAction(snapshot, action, params);

  if (emitJson) {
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
