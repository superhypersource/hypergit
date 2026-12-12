#!/usr/bin/env node
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_AGENT_MAX_ITERATIONS,
  executeHyperAction,
  redactSensitiveText,
  runBoundedAgentReview
} from '../src/core/engine.js';
import type {
  ActionParams,
  AgentReviewDirectiveRequest,
  HyperActionName,
  RepoSnapshot
} from '../src/core/types.js';
import { startMcpServer } from '../mcp/server.js';
import { createSnapshotLoader, loadRepoSnapshot } from './gitLoader.js';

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
  --verify        Run bounded TypeScript and Rust verification gates
  --json          Emit structured JSON output
  --tui           Emit TUI terminal view (default)
  --help, -h      Show help
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

export function startBridgeServer(options: {
  repoPath?: string;
  demo?: boolean;
  port: number;
  silent?: boolean;
}): Server {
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
    if (req.method === 'GET' && urlPath === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          mode: 'bridge',
          host: '127.0.0.1',
          port: options.port,
          repo: options.repoPath ?? process.cwd(),
          demo: Boolean(options.demo)
        })
      );
      return;
    }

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
            const snapshot = await snapshotLoader.load({
              repoPath: options.repoPath,
              demo: options.demo,
              stagedOnly: parsed.params?.stagedOnly,
              base: parsed.params?.base,
              head: parsed.params?.head,
              verify: parsed.params?.verify
            });
            const result = executeHyperAction(
              snapshot,
              parsed.action ?? 'inspect_repo',
              parsed.params ?? {}
            );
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

    if (req.method === 'POST' && urlPath === '/api/agent/review') {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        void (async () => {
          try {
            const parsed = JSON.parse(body || '{}') as Partial<AgentReviewDirectiveRequest>;
            const rawDirective = typeof parsed.directive === 'string' ? parsed.directive.trim() : '';
            if (!rawDirective) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'directive is required' }));
              return;
            }
            const preRedaction = redactSensitiveText(rawDirective);
            const maxIterations = Math.min(
              DEFAULT_AGENT_MAX_ITERATIONS,
              Math.max(1, Math.floor(parsed.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS))
            );
            const snapshot = await snapshotLoader.load({
              repoPath: options.repoPath,
              demo: options.demo,
              base: parsed.base,
              head: parsed.head,
              verify: parsed.verify ?? !options.demo
            });
            const reviewResponse = runBoundedAgentReview(snapshot, {
              directive: preRedaction.sanitizedText,
              file: parsed.file,
              rev: parsed.rev,
              base: parsed.base,
              head: parsed.head,
              maxIterations,
              verify: parsed.verify
            });
            const totalRedacted = preRedaction.redactedCount + reviewResponse.redactedCount;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ...reviewResponse,
                redactedCount: totalRedacted,
                redactedDirective: preRedaction.sanitizedText
              })
            );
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
    if (!options.silent) {
      process.stdout.write(
        `hypergit bridge listening on http://127.0.0.1:${options.port} (repo: ${options.repoPath ?? process.cwd()})\n`
      );
    }
  });
  return server;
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

  if (subcommand === 'mcp') {
    startMcpServer({ repoPath, demo });
    return;
  }

  if (subcommand === 'bridge') {
    const port = Number(getFlagValue(argv, '--port') ?? '7420') || 7420;
    startBridgeServer({ repoPath, demo, port });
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
    stagedOnly: argv.includes('--staged'),
    verify: argv.includes('--verify')
  };

  const snapshot = await loadRepoSnapshot({
    repoPath,
    demo,
    stagedOnly: params.stagedOnly,
    base: params.base,
    head: params.head,
    verify: params.verify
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

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`hypergit error: ${message}\n`);
    process.exitCode = 1;
  });
}
