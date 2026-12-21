#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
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
import {
  commitChanges,
  discardFile,
  GitMutationError,
  stageFiles,
  unstageFiles
} from './gitMutations.js';
import { executeGitWriteAction } from './gitWriter.js';
import {
  DEFAULT_MAX_BODY_BYTES,
  PayloadTooLargeError,
  attachServerErrorHandler,
  createHttpLifecycle,
  readLimitedBody,
  resolvePositiveInt,
  type HttpLifecycle
} from './lifecycle.js';

const DEFAULT_ALLOWED_BRIDGE_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173'
];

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
  stage         Stage file paths or all changes (--all) into the local Git index
  unstage       Unstage file paths or all staged changes (--all) from the local Git index
  commit        Run pre-commit secret scan and create a local Git commit
  branch        List, create, checkout, or safely delete (-d) local branches
  mcp           Start stdio JSON-RPC 2.0 MCP server
  bridge        Start local HTTP bridge for browser workbench live Git access

Options:
  --repo <path>          Target local Git repository (defaults to cwd or demo fallback)
  --port <n>             Port for bridge server (default: 7420)
  --allow-origin <url>   Additional allowed browser origin for bridge CORS (repeatable)
  --demo                 Force clean-room superhypersource/hypergit demo repository
  --file <path>          Filter diff to matching file path
  --limit <n>            Limit graph rows
  --base <ref>           Base Git ref for pr-review diff range
  --head <ref>           Head Git ref for pr-review diff range
  --staged               Check staged delta only
  --all, -A              Stage or unstage all changes
  --message, -m <m>      Commit message for hypergit commit
  --body <text>          Optional commit body text
  --checkout, -b         Switch to branch (or create & checkout with branch <name>)
  --delete, -d <n>       Safely delete a merged local branch
  --from <ref>           Start point ref when creating a branch
  --json                 Emit structured JSON output
  --tui                  Emit TUI terminal view (default)
  --help, -h             Show help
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
  '--allow-origin',
  '--file',
  '--limit',
  '--base',
  '--head',
  '--message',
  '-m',
  '--body',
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

function getFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      values.push(args[i + 1]);
      i++;
    }
  }
  return values;
}

function normalizeAllowedOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') {
    throw new Error(`Invalid --allow-origin value "${raw}": wildcard or empty origins are not permitted.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --allow-origin URL "${raw}": expected an http:// or https:// origin.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid --allow-origin protocol "${parsed.protocol}": only http: and https: are allowed.`);
  }
  return parsed.origin;
}

function buildAllowedOrigins(extraOrigins?: string[]): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_BRIDGE_ORIGINS);
  if (extraOrigins) {
    for (const rawEntry of extraOrigins) {
      for (const part of rawEntry.split(',')) {
        const trimmed = part.trim();
        if (trimmed) {
          allowed.add(normalizeAllowedOrigin(trimmed));
        }
      }
    }
  }
  return allowed;
}

function isValidBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export interface BridgeServerOptions {
  repoPath?: string;
  demo?: boolean;
  port?: number;
  allowOrigins?: string[];
  bridgeToken?: string;
  maxBodyBytes?: number;
  shutdownTimeoutMs?: number | string;
  isDraining?: () => boolean;
}

export function createBridgeServer(options: BridgeServerOptions = {}): Server {
  const allowedOrigins = buildAllowedOrigins(options.allowOrigins);
  const bridgeToken = options.bridgeToken ?? randomBytes(32).toString('hex');
  const snapshotLoader = createSnapshotLoader();
  const serializedSnapshots = new WeakMap<RepoSnapshot, string>();
  const maxBodyBytes = resolvePositiveInt(
    options.maxBodyBytes ?? process.env.HYPERGIT_MAX_BODY_BYTES,
    DEFAULT_MAX_BODY_BYTES
  );
  const isDraining = options.isDraining ?? (() => false);

  return createServer((req, res) => {
    res.setHeader('Vary', 'Origin');

    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      if (!allowedOrigins.has(originHeader)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden: origin not allowed' }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Hypergit-Token');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const rawUrl = req.url ?? '/';
    const [urlPath, queryString] = rawUrl.split('?');
    const query = new URLSearchParams(queryString ?? '');
    if (req.method === 'GET' && urlPath === '/health') {
      const draining = Boolean(isDraining());
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8'
      };
      if (draining) {
        headers.Connection = 'close';
      }
      res.writeHead(draining ? 503 : 200, headers);
      res.end(
        JSON.stringify({
          status: draining ? 'draining' : 'ok',
          ready: !draining,
          draining,
          service: 'hypergit-bridge'
        })
      );
      return;
    }

    if (!isValidBearerToken(req.headers.authorization, bridgeToken)) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer'
      });
      res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid bearer token' }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/snapshot') {
      if (query.get('fresh') === '1') {
        snapshotLoader.clear();
      }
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
      void (async () => {
        try {
          const body = await readLimitedBody(req, maxBodyBytes);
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
          if (err instanceof PayloadTooLargeError) {
            res.writeHead(413, {
              'Content-Type': 'application/json; charset=utf-8',
              Connection: 'close'
            });
            res.end(JSON.stringify({ error: err.message }), () => {
              req.destroy();
            });
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error).message }));
        }
      })();
      return;
    }

    const isMutationRoute =
      req.method === 'POST' &&
      (urlPath === '/api/stage' ||
        urlPath === '/api/unstage' ||
        urlPath === '/api/discard' ||
        urlPath === '/api/commit');

    if (isMutationRoute) {
      if (options.demo) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Mutations are disabled in demo mode' }));
        return;
      }

      void (async () => {
        try {
          const body = await readLimitedBody(req, maxBodyBytes);
          const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
          let extra: Record<string, unknown> = {};

          if (urlPath === '/api/stage') {
            extra = await stageFiles({
              repoPath: options.repoPath,
              paths: Array.isArray(parsed.paths) ? parsed.paths.map(String) : undefined,
              all: parsed.all === true
            });
          } else if (urlPath === '/api/unstage') {
            extra = await unstageFiles({
              repoPath: options.repoPath,
              paths: Array.isArray(parsed.paths) ? parsed.paths.map(String) : undefined,
              all: parsed.all === true
            });
          } else if (urlPath === '/api/discard') {
            const targetPath = typeof parsed.path === 'string' ? parsed.path : '';
            extra = await discardFile({
              repoPath: options.repoPath,
              path: targetPath
            });
          } else if (urlPath === '/api/commit') {
            const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
            const commitBody = typeof parsed.body === 'string' ? parsed.body : undefined;
            const amend = parsed.amend === true;
            extra = await commitChanges({
              repoPath: options.repoPath,
              subject,
              body: commitBody,
              amend
            });
          }

          await snapshotLoader.invalidate?.(options.repoPath);
          snapshotLoader.clear();
          const snapshot = await snapshotLoader.load({
            repoPath: options.repoPath,
            demo: options.demo
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...extra, snapshot }));
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            res.writeHead(413, {
              'Content-Type': 'application/json; charset=utf-8',
              Connection: 'close'
            });
            res.end(JSON.stringify({ error: err.message }), () => {
              req.destroy();
            });
            return;
          }
          const statusCode = err instanceof GitMutationError || err instanceof SyntaxError ? 400 : 500;
          res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: (err as Error).message }));
        }
      })();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

export function startBridgeServer(options: {
  repoPath?: string;
  demo?: boolean;
  port: number;
  allowOrigins?: string[];
  maxBodyBytes?: number;
  shutdownTimeoutMs?: number | string;
}): { server: Server; lifecycle: HttpLifecycle } {
  const bridgeToken = randomBytes(32).toString('hex');
  let lifecycle: HttpLifecycle | null = null;
  const server = createBridgeServer({
    repoPath: options.repoPath,
    demo: options.demo,
    allowOrigins: options.allowOrigins,
    bridgeToken,
    maxBodyBytes: options.maxBodyBytes,
    isDraining: () => Boolean(lifecycle?.isDraining())
  });

  lifecycle = createHttpLifecycle(server, {
    serviceName: 'hypergit-bridge',
    shutdownTimeoutMs: options.shutdownTimeoutMs
  });

  attachServerErrorHandler(server, {
    host: '127.0.0.1',
    port: options.port,
    serviceName: 'hypergit-bridge',
    onError: () => {
      lifecycle?.detachSignals();
      process.exitCode = 1;
    }
  });

  lifecycle.attachSignals();

  server.listen(options.port, '127.0.0.1', () => {
    const address = server.address();
    const boundPort = typeof address === 'object' && address ? address.port : options.port;
    process.stdout.write(
      `hypergit bridge listening on http://127.0.0.1:${boundPort} (repo: ${options.repoPath ?? process.cwd()})\n`
    );
    process.stdout.write(`Bridge token: ${bridgeToken}\n`);
  });

  return { server, lifecycle };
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
    const portRaw = getFlagValue(argv, '--port');
    const parsedPort = portRaw !== undefined ? Number(portRaw) : 7420;
    const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 7420;
    const allowOrigins = getFlagValues(argv, '--allow-origin');
    startBridgeServer({ repoPath, demo, port, allowOrigins });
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
      const subject = getFlagValue(restArgs, '--message', '-m');
      const body = getFlagValue(restArgs, '--body')?.trim();
      params = {
        message: subject && body ? `${subject}\n\n${body}` : subject
      };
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

function isMainModule(): boolean {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`hypergit error: ${message}\n`);
    process.exitCode = 1;
  });
}
