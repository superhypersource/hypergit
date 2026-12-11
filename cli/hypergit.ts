#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName, RepoSnapshot } from '../src/core/types.js';
import { startMcpServer } from '../mcp/server.js';
import {
  DiffLoadError,
  createSnapshotLoader,
  loadCommitDiff,
  loadRepoSnapshot
} from './gitLoader.js';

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

export function createBridgeServer(options: { repoPath?: string; demo?: boolean }): Server {
  const snapshotLoader = createSnapshotLoader();
  const serializedSnapshots = new WeakMap<RepoSnapshot, string>();
  return createServer((req, res) => {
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

    if (req.method === 'GET' && urlPath.startsWith('/api/commit/')) {
      let sha = '';
      try {
        sha = decodeURIComponent(urlPath.slice('/api/commit/'.length)).trim();
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Malformed commit SHA in URL' }));
        return;
      }

      if (!sha || sha.includes('/') || !/^[0-9a-f]{4,40}$/i.test(sha)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Invalid commit SHA: "${sha}"` }));
        return;
      }

      void loadCommitDiff({ repoPath: options.repoPath, demo: options.demo, sha })
        .then((files) => {
          const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
          const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ sha, files, totalAdditions, totalDeletions }));
        })
        .catch((err: unknown) => {
          const statusCode =
            err instanceof DiffLoadError ? (err.statusCode ?? 400) : 500;
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: message }));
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
              head: parsed.params?.head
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

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

function startBridgeServer(options: { repoPath?: string; demo?: boolean; port: number }): void {
  const server = createBridgeServer({ repoPath: options.repoPath, demo: options.demo });
  server.listen(options.port, '127.0.0.1', () => {
    process.stdout.write(
      `hypergit bridge listening on http://127.0.0.1:${options.port} (repo: ${options.repoPath ?? process.cwd()})\n`
    );
  });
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

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`hypergit error: ${message}\n`);
    process.exitCode = 1;
  });
}
