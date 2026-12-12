#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeHyperAction, isHyperActionName } from '../src/core/engine.js';
import type { ActionParams, HyperActionName, RepoSnapshot } from '../src/core/types.js';
import { startMcpServer } from '../mcp/server.js';
import { createSnapshotLoader, loadRepoSnapshot } from './gitLoader.js';

export const MAX_ACTION_BODY_BYTES = 64 * 1024;

export interface BridgeServerOptions {
  repoPath?: string;
  demo?: boolean;
  port: number;
  allowOrigins?: string[];
  authToken?: string;
}

export interface BridgeServerHandle {
  server: Server;
  token: string;
}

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
  --repo <path>           Target local Git repository (defaults to cwd or demo fallback)
  --port <n>              Port for bridge server (default: 7420)
  --allow-origin <origin> Allow an additional CORS origin for bridge (repeatable)
  --demo                  Force clean-room superhypersource/hypergit demo repository
  --file <path>           Filter diff to matching file path
  --limit <n>             Limit graph rows
  --base <ref>            Base Git ref for pr-review diff range
  --head <ref>            Head Git ref for pr-review diff range
  --staged                Check staged delta only
  --json                  Emit structured JSON output
  --tui                   Emit TUI terminal view (default)
  --help, -h              Show help
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function getFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      const raw = args[i + 1];
      for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (trimmed) {
          values.push(trimmed);
        }
      }
      i++;
    }
  }
  return values;
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isAllowedBridgeOrigin(origin: string, extraAllowedOrigins: ReadonlySet<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (parsed.origin !== origin || parsed.username || parsed.password) {
    return false;
  }

  if (extraAllowedOrigins.has(origin)) {
    return true;
  }

  if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    return true;
  }

  return false;
}

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function createBridgeServer(options: Omit<BridgeServerOptions, 'port'>): BridgeServerHandle {
  const snapshotLoader = createSnapshotLoader();
  const serializedSnapshots = new WeakMap<RepoSnapshot, string>();
  const token = options.authToken ?? randomBytes(24).toString('hex');
  const extraAllowedOrigins = new Set<string>();
  for (const raw of options.allowOrigins ?? []) {
    const normalized = normalizeOrigin(raw);
    if (normalized) {
      extraAllowedOrigins.add(normalized);
    }
  }

  const server = createServer((req, res) => {
    res.setHeader('Vary', 'Origin');

    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      if (!isAllowedBridgeOrigin(rawOrigin, extraAllowedOrigins)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Origin not allowed' }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', rawOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, token)) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer'
      });
      res.end(JSON.stringify({ error: 'Unauthorized: valid bearer token required' }));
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
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: (err as Error).message }));
        });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/action') {
      const contentLengthHeader = req.headers['content-length'];
      if (contentLengthHeader !== undefined) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_ACTION_BODY_BYTES) {
          req.pause();
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            Connection: 'close'
          });
          res.end(JSON.stringify({ error: 'Request body exceeds 64 KiB limit' }), () => {
            req.destroy();
          });
          return;
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let rejectedTooLarge = false;

      req.on('error', () => {
        // Ignore stream errors after intentional destroy or client abort.
      });

      req.on('data', (chunk: Buffer | string) => {
        if (rejectedTooLarge) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += buf.length;
        if (totalBytes > MAX_ACTION_BODY_BYTES) {
          rejectedTooLarge = true;
          req.pause();
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            Connection: 'close'
          });
          res.end(JSON.stringify({ error: 'Request body exceeds 64 KiB limit' }), () => {
            req.destroy();
          });
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => {
        if (rejectedTooLarge) return;
        void (async () => {
          try {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const parsed: unknown = JSON.parse(rawBody || '{}');
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Request body must be a JSON object' }));
              return;
            }
            const payload = parsed as { action?: unknown; params?: unknown };
            const action: HyperActionName =
              payload.action === undefined
                ? 'inspect_repo'
                : isHyperActionName(payload.action)
                  ? payload.action
                  : (() => {
                      throw new Error(`Unknown action: ${String(payload.action)}`);
                    })();

            if (
              payload.params !== undefined &&
              (typeof payload.params !== 'object' || payload.params === null || Array.isArray(payload.params))
            ) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'params must be a JSON object' }));
              return;
            }

            const actionParams: ActionParams =
              (payload.params as ActionParams | undefined) ?? {};
            const snapshot = await snapshotLoader.load({
              repoPath: options.repoPath,
              demo: options.demo,
              stagedOnly: actionParams.stagedOnly,
              base: actionParams.base,
              head: actionParams.head
            });
            const result = executeHyperAction(
              snapshot,
              action,
              actionParams
            );
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: (err as Error).message }));
          }
        })();
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return { server, token };
}

export function startBridgeServer(options: BridgeServerOptions): BridgeServerHandle {
  const handle = createBridgeServer(options);
  handle.server.listen(options.port, '127.0.0.1', () => {
    const address = handle.server.address();
    const boundPort = typeof address === 'object' && address ? address.port : options.port;
    process.stdout.write(
      `hypergit bridge listening on http://127.0.0.1:${boundPort} (repo: ${options.repoPath ?? process.cwd()})\n` +
        `Session token: ${handle.token}\n`
    );
  });
  return handle;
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
    const allowOrigins = getFlagValues(argv, '--allow-origin');
    startBridgeServer({ repoPath, demo, port, allowOrigins });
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

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`hypergit error: ${message}\n`);
    process.exitCode = 1;
  });
}
