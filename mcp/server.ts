#!/usr/bin/env node
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { createSnapshotLoader, type SnapshotLoader } from '../cli/gitLoader.js';
import { createMcpLifecycle } from '../cli/lifecycle.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const DEFAULT_MCP_MAX_CONCURRENT_CALLS = 4;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 15_000;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface StartMcpServerOptions {
  repoPath?: string;
  demo?: boolean;
  maxConcurrentCalls?: number;
  callTimeoutMs?: number;
  snapshotLoader?: SnapshotLoader;
  input?: Readable;
  output?: Writable;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  shutdownTimeoutMs?: number | string;
  registerSignals?: boolean;
}

export type McpServerOptions = StartMcpServerOptions;

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'hypergit_inspect_repo',
    description: 'Inspect repository HEAD, active branches, license, and dirty working tree files.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Optional local path to a Git repository.' },
        demo: { type: 'boolean', description: 'Use built-in superhypersource/hypergit demo dataset.' }
      }
    }
  },
  {
    name: 'hypergit_visual_diff',
    description: 'Return structured file/hunk diff and TUI summary for a revision or file.',
    inputSchema: {
      type: 'object',
      properties: {
        rev: { type: 'string', description: 'Commit SHA prefix or branch ref.' },
        file: { type: 'string', description: 'Optional file path filter.' }
      }
    }
  },
  {
    name: 'hypergit_branch_graph',
    description: 'Compute deterministic topological DAG branch lanes and commit graph.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum commit nodes to return.' }
      }
    }
  },
  {
    name: 'hypergit_pr_review',
    description: 'Evaluate PR blast radius, automated gates, secret safety, and merge readiness.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Base branch ref.' },
        head: { type: 'string', description: 'Head branch ref.' },
        verify: { type: 'boolean', description: 'Run bounded TypeScript and Rust verification gates.' }
      }
    }
  },
  {
    name: 'hypergit_secret_check',
    description: 'Scan commit diff or provided code snippet for leaked tokens and high-entropy secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        rev: { type: 'string', description: 'Optional commit SHA prefix to scan.' },
        snippet: { type: 'string', description: 'Optional inline text snippet to scan.' },
        stagedOnly: { type: 'boolean', description: 'Restrict check to staged changes.' }
      }
    }
  }
];

const TOOL_TO_ACTION: Record<string, HyperActionName> = {
  hypergit_inspect_repo: 'inspect_repo',
  hypergit_visual_diff: 'visual_diff',
  hypergit_branch_graph: 'branch_graph',
  hypergit_pr_review: 'pr_review',
  hypergit_secret_check: 'secret_check'
};

function createSendMessage(output: Writable) {
  return (msg: unknown): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };
}

function requestKey(id: string | number | null): string {
  return JSON.stringify(id);
}

export function startMcpServer(defaults: StartMcpServerOptions = {}): Promise<void> {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const maxConcurrentCalls = Math.max(
    1,
    Math.floor(defaults.maxConcurrentCalls ?? DEFAULT_MCP_MAX_CONCURRENT_CALLS)
  );
  const callTimeoutMs = Math.max(
    1,
    Math.floor(defaults.callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS)
  );
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const stderr = defaults.stderr ?? process.stderr;
  const sendMessage = createSendMessage(output);
  const rl = createInterface({ input, crlfDelay: Infinity });
  const activeRequests = new Map<string, AbortController>();
  const pendingTasks = new Set<Promise<void>>();
  let inFlightCalls = 0;

  const lifecycle = createMcpLifecycle({
    serviceName: 'hypergit-mcp',
    rl,
    stderr,
    shutdownTimeoutMs: defaults.shutdownTimeoutMs,
    waitForDrain: async () => {
      if (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
    onForceShutdown: () => {
      for (const controller of activeRequests.values()) {
        controller.abort('Shutdown deadline reached');
      }
      activeRequests.clear();
    }
  });

  if (defaults.registerSignals !== false) {
    lifecycle.attachSignals();
  }

  rl.on('line', (line) => {
    if (lifecycle.isShuttingDown()) return;

    const trimmed = line.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' }
      });
      return;
    }

    if (typeof req !== 'object' || req === null || Array.isArray(req)) {
      sendMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      });
      return;
    }

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      sendMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      });
      return;
    }

    if (req.method === 'notifications/initialized') {
      return;
    }

    if (req.method === 'notifications/cancelled') {
      const targetId = req.params?.requestId;
      if (targetId !== undefined) {
        const key = requestKey(targetId as string | number | null);
        const controller = activeRequests.get(key);
        if (controller) {
          const reason = typeof req.params?.reason === 'string' ? req.params.reason : 'Request cancelled';
          controller.abort(reason);
          activeRequests.delete(key);
        }
      }
      return;
    }

    if (req.method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, logging: {} },
          serverInfo: {
            name: 'hypergit-mcp',
            version: '0.1.0',
            organization: 'superhypersource',
            license: 'AGPL-3.0-or-later'
          }
        }
      });
      return;
    }

    if (req.method === 'ping' || req.method === 'logging/setLevel') {
      sendMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {}
      });
      return;
    }

    if (req.method === 'tools/list') {
      sendMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: { tools: MCP_TOOL_DEFINITIONS }
      });
      return;
    }

    if (req.method === 'tools/call') {
      const toolName = String(req.params?.name ?? '');
      const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const action = TOOL_TO_ACTION[toolName];
      const requestId = req.id ?? null;

      if (!action) {
        sendMessage({
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32602, message: `Unknown MCP tool: ${toolName}` }
        });
        return;
      }

      const params: ActionParams = {
        rev: typeof toolArgs.rev === 'string' ? toolArgs.rev : undefined,
        file: typeof toolArgs.file === 'string' ? toolArgs.file : undefined,
        limit: typeof toolArgs.limit === 'number' ? toolArgs.limit : undefined,
        base: typeof toolArgs.base === 'string' ? toolArgs.base : undefined,
        head: typeof toolArgs.head === 'string' ? toolArgs.head : undefined,
        stagedOnly: typeof toolArgs.stagedOnly === 'boolean' ? toolArgs.stagedOnly : undefined,
        snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined,
        verify: typeof toolArgs.verify === 'boolean' ? toolArgs.verify : undefined
      };

      if (inFlightCalls >= maxConcurrentCalls) {
        sendMessage({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32001,
            message: `Server busy: concurrency limit (${maxConcurrentCalls}) reached`
          }
        });
        return;
      }

      const meta =
        typeof req.params?._meta === 'object' &&
        req.params._meta !== null &&
        !Array.isArray(req.params._meta)
          ? (req.params._meta as Record<string, unknown>)
          : undefined;
      const rawToken = meta?.progressToken;
      const progressToken =
        typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken))
          ? rawToken
          : undefined;

      const key = requestKey(requestId);
      const controller = new AbortController();
      activeRequests.set(key, controller);
      inFlightCalls += 1;
      let settled = false;

      const releaseSlot = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        inFlightCalls = Math.max(0, inFlightCalls - 1);
        activeRequests.delete(key);
        return true;
      };

      const finish = (payload: unknown): void => {
        if (!releaseSlot()) return;
        sendMessage(payload);
      };

      controller.signal.addEventListener(
        'abort',
        () => {
          releaseSlot();
        },
        { once: true }
      );

      const timer = setTimeout(() => {
        if (settled) return;
        finish({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32002,
            message: `Tool call "${toolName}" timed out after ${callTimeoutMs}ms`
          }
        });
        controller.abort('Tool call timed out');
      }, callTimeoutMs);

      const emitProgress = (progress: number, total: number, message: string): void => {
        if (progressToken === undefined || settled || controller.signal.aborted) return;
        sendMessage({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken,
            progress,
            total,
            message
          }
        });
      };

      emitProgress(0, 2, `Loading repository snapshot for ${toolName}`);

      const task = snapshotLoader
        .load({
          repoPath: typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath,
          demo: typeof toolArgs.demo === 'boolean' ? toolArgs.demo : defaults.demo,
          stagedOnly: params.stagedOnly,
          base: params.base,
          head: params.head,
          verify: params.verify,
          signal: controller.signal
        })
        .then((snapshot) => {
          if (settled || controller.signal.aborted) {
            return;
          }
          emitProgress(1, 2, `Executing ${toolName}`);
          const result = executeHyperAction(snapshot, action, params);
          if (settled || controller.signal.aborted) {
            return;
          }
          emitProgress(2, 2, `Completed ${toolName}`);
          finish({
            jsonrpc: '2.0',
            id: requestId,
            result: {
              content: [{ type: 'text', text: result.tuiText }],
              structuredContent: result
            }
          });
        })
        .catch((err: unknown) => {
          if (settled || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            releaseSlot();
            return;
          }
          finish({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
          });
        })
        .finally(() => {
          releaseSlot();
        });

      pendingTasks.add(task);
      void task.finally(() => {
        pendingTasks.delete(task);
      });
      return;
    }

    if (req.id !== undefined) {
      sendMessage({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      });
    }
  });

  return new Promise<void>((resolveDone) => {
    rl.once('close', () => {
      lifecycle.detachSignals();
      void Promise.allSettled([...pendingTasks]).then(() => {
        for (const controller of activeRequests.values()) {
          controller.abort('Transport closed');
        }
        activeRequests.clear();
        resolveDone();
      });
    });
  });
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const demo = process.argv.includes('--demo');
  const repoIdx = process.argv.indexOf('--repo');
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : undefined;
  startMcpServer({ demo, repoPath });
}
