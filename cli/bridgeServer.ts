import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName, RepoSnapshot } from '../src/core/types.js';
import { createSnapshotLoader } from './gitLoader.js';
import {
  commitChanges,
  discardFile,
  GitMutationError,
  stageFiles,
  unstageFiles
} from './gitMutations.js';

export const BRIDGE_TOKEN_HEADER = 'x-hypergit-token';

export interface BridgeServerOptions {
  repoPath?: string;
  demo?: boolean;
  port: number;
  token?: string;
}

export interface BridgeServerHandle {
  server: Server;
  token: string;
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function tokensMatch(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => resolveBody(body));
    req.on('error', (err) => rejectBody(err));
  });
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function extractRequestToken(req: IncomingMessage): string | undefined {
  const headerVal = req.headers[BRIDGE_TOKEN_HEADER];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

export function createBridgeServer(options: BridgeServerOptions): BridgeServerHandle {
  const snapshotLoader = createSnapshotLoader();
  const serializedSnapshots = new WeakMap<RepoSnapshot, string>();
  const sessionToken = options.token ?? randomBytes(24).toString('hex');

  const server = createServer((req, res) => {
    const origin = req.headers.origin;
    const originIsLoopback = isLoopbackOrigin(origin);

    if (origin && originIsLoopback) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Hypergit-Token, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'X-Hypergit-Token');

    if (req.method === 'OPTIONS') {
      if (origin && !originIsLoopback) {
        sendJson(res, 403, { error: 'Forbidden: non-loopback origin' });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const rawUrl = req.url ?? '/';
    const [urlPath, queryString] = rawUrl.split('?');
    const query = new URLSearchParams(queryString ?? '');

    if (req.method === 'GET' && urlPath === '/api/snapshot') {
      if (origin && !originIsLoopback) {
        sendJson(res, 403, { error: 'Forbidden: non-loopback origin' });
        return;
      }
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
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Hypergit-Token': sessionToken
          });
          res.end(payload);
        })
        .catch((err: unknown) => {
          sendJson(res, 500, { error: (err as Error).message });
        });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/action') {
      void readJsonBody(req)
        .then(async (body) => {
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
          sendJson(res, 200, result);
        })
        .catch((err: unknown) => {
          sendJson(res, 400, { error: (err as Error).message });
        });
      return;
    }

    const isMutationRoute =
      req.method === 'POST' &&
      (urlPath === '/api/stage' ||
        urlPath === '/api/unstage' ||
        urlPath === '/api/discard' ||
        urlPath === '/api/commit');

    if (isMutationRoute) {
      if (origin && !originIsLoopback) {
        sendJson(res, 403, { error: 'Forbidden: non-loopback Origin header rejected' });
        return;
      }
      const reqToken = extractRequestToken(req);
      if (!tokensMatch(sessionToken, reqToken)) {
        sendJson(res, 403, { error: 'Forbidden: missing or invalid bridge session token' });
        return;
      }
      if (options.demo) {
        sendJson(res, 400, { error: 'Mutations are disabled in demo mode' });
        return;
      }

      void readJsonBody(req)
        .then(async (body) => {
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

          snapshotLoader.clear();
          const snapshot = await snapshotLoader.load({
            repoPath: options.repoPath,
            demo: options.demo
          });
          sendJson(res, 200, { ok: true, ...extra, snapshot });
        })
        .catch((err: unknown) => {
          const statusCode = err instanceof GitMutationError || err instanceof SyntaxError ? 400 : 500;
          sendJson(res, statusCode, { error: (err as Error).message });
        });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  return {
    server,
    token: sessionToken,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      })
  };
}

export function startBridgeServer(options: BridgeServerOptions): BridgeServerHandle {
  const handle = createBridgeServer(options);
  handle.server.listen(options.port, '127.0.0.1', () => {
    const addr = handle.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : options.port;
    process.stdout.write(
      `hypergit bridge listening on http://127.0.0.1:${actualPort} (repo: ${options.repoPath ?? process.cwd()})\n`
    );
    process.stdout.write(`hypergit bridge session token: ${handle.token}\n`);
  });
  return handle;
}
