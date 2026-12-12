#!/usr/bin/env node
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { createSnapshotLoader, type SnapshotLoader } from '../cli/gitLoader.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpServerDefaults {
  repoPath?: string;
  demo?: boolean;
}

export interface McpHandlerContext {
  defaults?: McpServerDefaults;
  snapshotLoader?: SnapshotLoader;
  signal?: AbortSignal;
  onProgress?: (
    progressToken: string | number,
    progress: number,
    total: number,
    message: string
  ) => void;
}

export interface StartMcpServerOptions extends McpServerDefaults {
  snapshotLoader?: SnapshotLoader;
  input?: Readable;
  output?: Writable;
}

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
        head: { type: 'string', description: 'Head branch ref.' }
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

function isValidRequestId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function createSendMessage(output: Writable) {
  return (msg: unknown): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };
}

function requestKey(id: JsonRpcId): string {
  return JSON.stringify(id);
}

/**
 * Pure JSON-RPC 2.0 MCP message handler for hypergit.
 */
export async function handleMcpMessage(
  raw: unknown,
  context: McpHandlerContext = {}
): Promise<JsonRpcResponse | null> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return errorResponse(null, -32600, 'Invalid Request');
  }

  const req = raw as Partial<JsonRpcRequest>;
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    const id: JsonRpcId = hasId && isValidRequestId(req.id) ? req.id : null;
    return errorResponse(id, -32600, 'Invalid JSON-RPC 2.0 request');
  }

  if (hasId && !isValidRequestId(req.id)) {
    return errorResponse(null, -32600, 'Invalid JSON-RPC 2.0 request id');
  }

  // Notifications omit id and expect no response frame.
  if (!hasId) {
    return null;
  }

  const id: JsonRpcId = req.id ?? null;
  const params =
    typeof req.params === 'object' && req.params !== null && !Array.isArray(req.params)
      ? req.params
      : {};

  switch (req.method) {
    case 'initialize':
      return okResponse(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {}, logging: {} },
        serverInfo: {
          name: 'hypergit-mcp',
          version: '0.1.0',
          organization: 'superhypersource',
          license: 'AGPL-3.0-or-later'
        }
      });

    case 'ping':
    case 'logging/setLevel':
      return okResponse(id, {});

    case 'tools/list':
      return okResponse(id, { tools: MCP_TOOL_DEFINITIONS });

    case 'tools/call': {
      const toolName = String(params.name ?? '');
      const rawArgs = params.arguments;
      const toolArgs =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const action = TOOL_TO_ACTION[toolName];

      if (!action) {
        return errorResponse(id, -32602, `Unknown MCP tool: ${toolName}`);
      }

      const actionParams: ActionParams = {
        rev: typeof toolArgs.rev === 'string' ? toolArgs.rev : undefined,
        file: typeof toolArgs.file === 'string' ? toolArgs.file : undefined,
        limit: typeof toolArgs.limit === 'number' ? toolArgs.limit : undefined,
        base: typeof toolArgs.base === 'string' ? toolArgs.base : undefined,
        head: typeof toolArgs.head === 'string' ? toolArgs.head : undefined,
        stagedOnly: typeof toolArgs.stagedOnly === 'boolean' ? toolArgs.stagedOnly : undefined,
        snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined
      };

      const meta =
        typeof params._meta === 'object' && params._meta !== null && !Array.isArray(params._meta)
          ? (params._meta as Record<string, unknown>)
          : undefined;
      const rawToken = meta?.progressToken;
      const progressToken =
        typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken))
          ? rawToken
          : undefined;

      const emitProgress = (progress: number, total: number, message: string): void => {
        if (progressToken === undefined || context.signal?.aborted) return;
        context.onProgress?.(progressToken, progress, total, message);
      };

      const defaults = context.defaults ?? {};
      const snapshotLoader = context.snapshotLoader ?? createSnapshotLoader();

      emitProgress(0, 2, `Loading repository snapshot for ${toolName}`);

      try {
        const snapshot = await snapshotLoader.load({
          repoPath: typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath,
          demo: typeof toolArgs.demo === 'boolean' ? toolArgs.demo : defaults.demo,
          stagedOnly: actionParams.stagedOnly,
          base: actionParams.base,
          head: actionParams.head,
          signal: context.signal
        });
        if (context.signal?.aborted) {
          return null;
        }
        emitProgress(1, 2, `Executing ${toolName}`);
        const result = executeHyperAction(snapshot, action, actionParams);
        if (context.signal?.aborted) {
          return null;
        }
        emitProgress(2, 2, `Completed ${toolName}`);
        return okResponse(id, {
          content: [{ type: 'text', text: result.tuiText }],
          structuredContent: result
        });
      } catch (err: unknown) {
        if (context.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        return errorResponse(id, -32603, message);
      }
    }

    default:
      return errorResponse(id, -32601, `Method not found: ${req.method}`);
  }
}

/**
 * Starts the newline-delimited JSON-RPC 2.0 MCP stdio server.
 * Diagnostics must go to stderr so stdout remains strictly JSON-RPC frames.
 */
export function startMcpServer(defaults: StartMcpServerOptions = {}): Promise<void> {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const sendMessage = createSendMessage(output);
  const rl = createInterface({ input, crlfDelay: Infinity });
  const activeRequests = new Map<string, AbortController>();
  let dispatchChain: Promise<void> = Promise.resolve();

  rl.on('line', (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      dispatchChain = dispatchChain.then(() => {
        sendMessage(errorResponse(null, -32700, 'Parse error: invalid JSON-RPC payload'));
      });
      return;
    }

    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const req = parsed as Partial<JsonRpcRequest>;
      const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
      if (req.jsonrpc === '2.0' && req.method === 'notifications/cancelled' && !hasId) {
        const targetId = req.params?.requestId;
        if (targetId !== undefined && isValidRequestId(targetId)) {
          const key = requestKey(targetId);
          const controller = activeRequests.get(key);
          if (controller) {
            const reason =
              typeof req.params?.reason === 'string' ? req.params.reason : 'Request cancelled';
            controller.abort(reason);
            activeRequests.delete(key);
          }
        }
        return;
      }
    }

    let requestAbortKey: string | undefined;
    let controller: AbortController | undefined;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const req = parsed as Partial<JsonRpcRequest>;
      const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
      if (req.jsonrpc === '2.0' && req.method === 'tools/call' && hasId && isValidRequestId(req.id)) {
        requestAbortKey = requestKey(req.id ?? null);
        controller = new AbortController();
        activeRequests.set(requestAbortKey, controller);
      }
    }

    dispatchChain = dispatchChain.then(async () => {
      try {
        let response: JsonRpcResponse | null;
        try {
          response = await handleMcpMessage(parsed, {
            defaults,
            snapshotLoader,
            signal: controller?.signal,
            onProgress: (progressToken, progress, total, message) => {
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
            }
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          response = errorResponse(null, -32603, message);
        }

        if (response !== null) {
          sendMessage(response);
        }
      } finally {
        if (requestAbortKey !== undefined) {
          activeRequests.delete(requestAbortKey);
        }
      }
    });
  });

  return new Promise<void>((resolveDone) => {
    rl.once('close', () => {
      void dispatchChain.finally(() => {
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
  void startMcpServer({ demo, repoPath }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`hypergit-mcp error: ${message}\n`);
    process.exitCode = 1;
  });
}
