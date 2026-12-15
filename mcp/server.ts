#!/usr/bin/env node
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type {
  ActionParams,
  BranchOperation,
  HyperActionName,
  HyperWriteActionName,
  PrReviewReport,
  SecretScanReport
} from '../src/core/types.js';
import { createSnapshotLoader, type SnapshotLoader } from '../cli/gitLoader.js';
import { executeGitWriteAction } from '../cli/gitWriter.js';
import { createMcpLifecycle } from '../cli/lifecycle.js';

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

export interface StartMcpServerOptions {
  repoPath?: string;
  demo?: boolean;
  snapshotLoader?: SnapshotLoader;
  input?: Readable;
  output?: Writable;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  shutdownTimeoutMs?: number | string;
  registerSignals?: boolean;
}

export interface McpServerDefaults {
  repoPath?: string;
  demo?: boolean;
  snapshotLoader?: SnapshotLoader;
  writeExecutor?: typeof executeGitWriteAction;
  sendNotification?: (msg: unknown) => void;
}

export interface MeshEnvelope {
  traceId: string;
  parentSpanId?: string;
  hopCount: number;
  maxHops: number;
  depth: number;
  maxDepth: number;
  deadlineMs?: number;
  visitedEdges: string[];
}

export interface McpHandlerContext {
  defaults?: Pick<McpServerDefaults, 'repoPath' | 'demo'>;
  snapshotLoader?: SnapshotLoader;
  signal?: AbortSignal;
  onProgress?: (
    progressToken: string | number,
    progress: number,
    total: number,
    message: string
  ) => void;
}

const COMMON_REPO_PROPERTIES = {
  repoPath: { type: 'string', description: 'Optional local path to a Git repository.' },
  demo: { type: 'boolean', description: 'Use built-in superhypersource/hypergit demo dataset.' }
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'hypergit_inspect_repo',
    description: 'Inspect repository HEAD, active branches, license, and dirty working tree files.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES
      }
    }
  },
  {
    name: 'hypergit_visual_diff',
    description: 'Return structured file/hunk diff and TUI summary for a revision or file.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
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
        ...COMMON_REPO_PROPERTIES,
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
        ...COMMON_REPO_PROPERTIES,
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
        ...COMMON_REPO_PROPERTIES,
        rev: { type: 'string', description: 'Optional commit SHA prefix to scan.' },
        snippet: { type: 'string', description: 'Optional inline text snippet to scan.' },
        stagedOnly: { type: 'boolean', description: 'Restrict check to staged changes.' }
      }
    }
  },
  {
    name: 'hypergit_stage',
    description: 'Stage local file changes into the Git index (disallowed in demo mode).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repository-relative file paths to stage.'
        },
        all: {
          type: 'boolean',
          description: 'Stage all modified, deleted, and untracked files (git add -A).'
        }
      }
    }
  },
  {
    name: 'hypergit_unstage',
    description: 'Unstage file changes from the Git index (disallowed in demo mode).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repository-relative file paths to unstage.'
        },
        all: {
          type: 'boolean',
          description: 'Unstage all currently staged paths.'
        }
      }
    }
  },
  {
    name: 'hypergit_commit',
    description:
      'Run mandatory pre-commit secret scan on staged changes and create a local Git commit if clean.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        message: { type: 'string', description: 'Commit message (required, non-empty).' }
      },
      required: ['message']
    }
  },
  {
    name: 'hypergit_branch',
    description: 'List, create, checkout, or safely delete (-d) local Git branches.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        operation: {
          type: 'string',
          enum: ['list', 'create', 'checkout', 'delete'],
          description: 'Branch operation to perform (defaults to create when name is set, else list).'
        },
        name: { type: 'string', description: 'Local branch name for create, checkout, or delete.' },
        checkout: {
          type: 'boolean',
          description: 'When creating a branch, also switch HEAD to the new branch.'
        },
        startPoint: {
          type: 'string',
          description: 'Optional commit/ref start point when creating a branch.'
        }
      }
    }
  }
];

const TOOL_TO_ACTION: Record<string, HyperActionName> = {
  hypergit_inspect_repo: 'inspect_repo',
  hypergit_visual_diff: 'visual_diff',
  hypergit_branch_graph: 'branch_graph',
  hypergit_pr_review: 'pr_review',
  hypergit_secret_check: 'secret_check',
  hypergit_stage: 'stage',
  hypergit_unstage: 'unstage',
  hypergit_commit: 'commit',
  hypergit_branch: 'branch'
};

const WRITE_ACTIONS = new Set<HyperActionName>(['stage', 'unstage', 'commit', 'branch']);
const VALID_BRANCH_OPS = new Set<BranchOperation>(['list', 'create', 'checkout', 'delete']);

function isWriteAction(action: HyperActionName): action is HyperWriteActionName {
  return WRITE_ACTIONS.has(action);
}

function isValidRequestId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function requestKey(id: JsonRpcId): string {
  return JSON.stringify(id);
}

function makeToolError(id: JsonRpcId, message: string, structuredContent?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{ type: 'text', text: message }],
      ...(structuredContent !== undefined ? { structuredContent } : {})
    }
  };
}

function validateWriteToolArgs(
  action: HyperWriteActionName,
  toolArgs: Record<string, unknown>
): { ok: true; params: ActionParams } | { ok: false; error: string } {
  if (action === 'stage' || action === 'unstage') {
    const all = typeof toolArgs.all === 'boolean' ? toolArgs.all : false;
    if (toolArgs.paths !== undefined && !Array.isArray(toolArgs.paths)) {
      return { ok: false, error: `Invalid "paths" argument for ${action}: expected an array of strings.` };
    }
    const rawPaths = Array.isArray(toolArgs.paths) ? toolArgs.paths : [];
    if (!all && rawPaths.length === 0) {
      return {
        ok: false,
        error: `Missing required parameter for ${action}: provide non-empty "paths" array or "all": true.`
      };
    }
    for (const p of rawPaths) {
      if (typeof p !== 'string' || !p.trim()) {
        return { ok: false, error: `Invalid entry in "paths" for ${action}: every path must be a non-empty string.` };
      }
    }
    return { ok: true, params: { paths: rawPaths as string[], all } };
  }

  if (action === 'commit') {
    if (typeof toolArgs.message !== 'string' || !toolArgs.message.trim()) {
      return { ok: false, error: 'Missing required parameter "message" for hypergit_commit.' };
    }
    return { ok: true, params: { message: toolArgs.message } };
  }

  // branch
  let branchOperation: BranchOperation;
  if (toolArgs.operation !== undefined) {
    if (typeof toolArgs.operation !== 'string' || !VALID_BRANCH_OPS.has(toolArgs.operation as BranchOperation)) {
      return {
        ok: false,
        error: `Invalid "operation" for hypergit_branch: expected one of list, create, checkout, delete.`
      };
    }
    branchOperation = toolArgs.operation as BranchOperation;
  } else {
    branchOperation = typeof toolArgs.name === 'string' && toolArgs.name.trim() ? 'create' : 'list';
  }

  const branchName = typeof toolArgs.name === 'string' ? toolArgs.name.trim() : undefined;
  if (branchOperation !== 'list' && !branchName) {
    return {
      ok: false,
      error: `Missing required parameter "name" for hypergit_branch operation "${branchOperation}".`
    };
  }

  return {
    ok: true,
    params: {
      branchOperation,
      branchName,
      checkout: typeof toolArgs.checkout === 'boolean' ? toolArgs.checkout : undefined,
      startPoint: typeof toolArgs.startPoint === 'string' ? toolArgs.startPoint : undefined
    }
  };
}

function parseMeshEnvelope(raw: unknown): MeshEnvelope | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.traceId !== 'string' || obj.traceId.trim().length === 0) {
    return undefined;
  }
  const hopCount = typeof obj.hopCount === 'number' && Number.isFinite(obj.hopCount) ? obj.hopCount : 0;
  const maxHops = typeof obj.maxHops === 'number' && Number.isFinite(obj.maxHops) ? obj.maxHops : 12;
  const depth = typeof obj.depth === 'number' && Number.isFinite(obj.depth) ? obj.depth : 0;
  const maxDepth = typeof obj.maxDepth === 'number' && Number.isFinite(obj.maxDepth) ? obj.maxDepth : 4;
  const deadlineMs =
    typeof obj.deadlineMs === 'number' && Number.isFinite(obj.deadlineMs)
      ? obj.deadlineMs
      : undefined;
  const visitedEdges = Array.isArray(obj.visitedEdges)
    ? obj.visitedEdges.filter((edge): edge is string => typeof edge === 'string')
    : [];

  return {
    traceId: obj.traceId,
    ...(typeof obj.parentSpanId === 'string' ? { parentSpanId: obj.parentSpanId } : {}),
    hopCount,
    maxHops,
    depth,
    maxDepth,
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    visitedEdges
  };
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

export function createMcpRequestHandler(defaults: McpServerDefaults = {}) {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const writeExecutor = defaults.writeExecutor ?? executeGitWriteAction;
  const activeRequests = new Map<string, AbortController>();

  function abortAll(reason = 'Transport closed'): void {
    for (const controller of activeRequests.values()) {
      controller.abort(reason);
    }
    activeRequests.clear();
  }

  function registerController(id: JsonRpcId): { key: string; controller: AbortController } {
    const key = requestKey(id);
    const existing = activeRequests.get(key);
    if (existing) {
      return { key, controller: existing };
    }
    const controller = new AbortController();
    activeRequests.set(key, controller);
    return { key, controller };
  }

  function cancelRequest(targetId: unknown, reason?: unknown): void {
    if (targetId !== undefined && isValidRequestId(targetId)) {
      const key = requestKey(targetId);
      const controller = activeRequests.get(key);
      if (controller) {
        const abortReason = typeof reason === 'string' ? reason : 'Request cancelled';
        controller.abort(abortReason);
        activeRequests.delete(key);
      }
    }
  }

  async function handleRequest(
    raw: unknown,
    externalSignal?: AbortSignal
  ): Promise<JsonRpcResponse | null> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id');

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      const id: JsonRpcId = hasId && isValidRequestId(req.id) ? req.id : null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      };
    }

    if (hasId && !isValidRequestId(req.id)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request id' }
      };
    }

    if (req.method === 'notifications/cancelled') {
      cancelRequest(req.params?.requestId, req.params?.reason);
      return null;
    }

    // Notifications omit id and expect no response frame.
    if (!hasId) {
      return null;
    }

    const requestId: JsonRpcId = req.id ?? null;

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: requestId,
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
      };
    }

    if (req.method === 'ping' || req.method === 'logging/setLevel') {
      return {
        jsonrpc: '2.0',
        id: requestId,
        result: {}
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: requestId,
        result: { tools: MCP_TOOL_DEFINITIONS }
      };
    }

    if (req.method === 'tools/call') {
      const paramsObj =
        typeof req.params === 'object' && req.params !== null && !Array.isArray(req.params)
          ? req.params
          : {};
      const toolName = String(paramsObj.name ?? '');
      const rawArgs = paramsObj.arguments;
      const toolArgs =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const action = TOOL_TO_ACTION[toolName];

      if (!action) {
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32602, message: `Unknown MCP tool: ${toolName}` }
        };
      }

      const repoPath = typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath;
      const demo = typeof toolArgs.demo === 'boolean' ? toolArgs.demo : Boolean(defaults.demo);

      const meta =
        typeof paramsObj._meta === 'object' &&
        paramsObj._meta !== null &&
        !Array.isArray(paramsObj._meta)
          ? (paramsObj._meta as Record<string, unknown>)
          : undefined;
      const rawToken = meta?.progressToken;
      const progressToken =
        typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken))
          ? rawToken
          : undefined;
      const mesh = parseMeshEnvelope(meta?.mesh);

      const { key, controller } = registerController(requestId);
      const cancelSignal = externalSignal
        ? AbortSignal.any([controller.signal, externalSignal])
        : controller.signal;

      let deadlineController: AbortController | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      if (mesh?.deadlineMs !== undefined) {
        const remainingMs = mesh.deadlineMs - Date.now();
        if (remainingMs <= 0) {
          activeRequests.delete(key);
          return makeToolError(requestId, 'Mesh deadline exceeded', {
            code: 'DEADLINE_EXCEEDED',
            traceId: mesh.traceId
          });
        }
        deadlineController = new AbortController();
        deadlineTimer = setTimeout(() => {
          const timeoutErr = new Error('Mesh deadline exceeded');
          timeoutErr.name = 'TimeoutError';
          deadlineController?.abort(timeoutErr);
        }, remainingMs);
      }

      const deadlineSignal = deadlineController?.signal;
      const effectiveSignal = combineSignals(cancelSignal, deadlineSignal) ?? cancelSignal;

      const emitProgress = (progress: number, total: number, message: string): void => {
        if (progressToken === undefined || effectiveSignal.aborted || !defaults.sendNotification) return;
        defaults.sendNotification({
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

      if (isWriteAction(action)) {
        try {
          if (demo) {
            return makeToolError(
              requestId,
              `Write tool "${toolName}" is not permitted while demo mode is active.`
            );
          }

          const validated = validateWriteToolArgs(action, toolArgs);
          if (!validated.ok) {
            return {
              jsonrpc: '2.0',
              id: requestId,
              error: { code: -32602, message: validated.error }
            };
          }

          if (cancelSignal.aborted) {
            return null;
          }
          if (deadlineSignal?.aborted) {
            return makeToolError(requestId, 'Mesh deadline exceeded', {
              code: 'DEADLINE_EXCEEDED',
              traceId: mesh?.traceId
            });
          }

          emitProgress(0, 2, `Executing ${toolName}`);
          const outcome = await writeExecutor(action, validated.params, {
            repoPath,
            demo: false,
            snapshotLoader,
            signal: effectiveSignal
          });
          if (cancelSignal.aborted) {
            return null;
          }
          if (deadlineSignal?.aborted) {
            return makeToolError(requestId, 'Mesh deadline exceeded', {
              code: 'DEADLINE_EXCEEDED',
              traceId: mesh?.traceId
            });
          }
          emitProgress(2, 2, `Completed ${toolName}`);
          return {
            jsonrpc: '2.0',
            id: requestId,
            result: {
              ...(outcome.ok ? {} : { isError: true }),
              content: [{ type: 'text', text: outcome.actionResult.tuiText }],
              structuredContent: outcome.actionResult
            }
          };
        } catch (err: unknown) {
          if (cancelSignal.aborted) {
            return null;
          }
          if (deadlineSignal?.aborted) {
            return makeToolError(requestId, 'Mesh deadline exceeded', {
              code: 'DEADLINE_EXCEEDED',
              traceId: mesh?.traceId
            });
          }
          if (err instanceof Error && err.name === 'AbortError') {
            return null;
          }
          return {
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
          };
        } finally {
          clearTimeout(deadlineTimer);
          activeRequests.delete(key);
        }
      }

      const params: ActionParams = {
        rev: typeof toolArgs.rev === 'string' ? toolArgs.rev : undefined,
        file: typeof toolArgs.file === 'string' ? toolArgs.file : undefined,
        limit: typeof toolArgs.limit === 'number' ? toolArgs.limit : undefined,
        base: typeof toolArgs.base === 'string' ? toolArgs.base : undefined,
        head: typeof toolArgs.head === 'string' ? toolArgs.head : undefined,
        stagedOnly: typeof toolArgs.stagedOnly === 'boolean' ? toolArgs.stagedOnly : undefined,
        snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined
      };

      emitProgress(0, 2, `Loading repository snapshot for ${toolName}`);

      try {
        const snapshot = await snapshotLoader.load({
          repoPath,
          demo,
          stagedOnly: params.stagedOnly,
          base: params.base,
          head: params.head,
          rev: params.rev,
          limit: params.limit,
          runChecks: action === 'pr_review',
          signal: effectiveSignal
        });
        if (cancelSignal.aborted) {
          return null;
        }
        if (deadlineSignal?.aborted) {
          return makeToolError(requestId, 'Mesh deadline exceeded', {
            code: 'DEADLINE_EXCEEDED',
            traceId: mesh?.traceId
          });
        }
        emitProgress(1, 2, `Executing ${toolName}`);
        const result = executeHyperAction(snapshot, action, params);
        if (cancelSignal.aborted) {
          return null;
        }
        if (deadlineSignal?.aborted) {
          return makeToolError(requestId, 'Mesh deadline exceeded', {
            code: 'DEADLINE_EXCEEDED',
            traceId: mesh?.traceId
          });
        }

        let isError = false;
        if (action === 'secret_check') {
          const report = result.data as SecretScanReport;
          if (report.passed === false) {
            isError = true;
          }
        } else if (action === 'pr_review') {
          const report = result.data as PrReviewReport;
          const hasFailedGate = report.gates?.some((g) => g.status === 'fail') ?? false;
          if (report.mergeable === false || hasFailedGate) {
            isError = true;
          }
        }

        emitProgress(2, 2, `Completed ${toolName}`);
        return {
          jsonrpc: '2.0',
          id: requestId,
          result: {
            ...(isError ? { isError: true } : {}),
            content: [{ type: 'text', text: result.tuiText }],
            structuredContent: result
          }
        };
      } catch (err: unknown) {
        if (cancelSignal.aborted) {
          return null;
        }
        if (deadlineSignal?.aborted) {
          return makeToolError(requestId, 'Mesh deadline exceeded', {
            code: 'DEADLINE_EXCEEDED',
            traceId: mesh?.traceId
          });
        }
        if (err instanceof Error && err.name === 'AbortError') {
          return null;
        }
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
        };
      } finally {
        clearTimeout(deadlineTimer);
        activeRequests.delete(key);
      }
    }

    return {
      jsonrpc: '2.0',
      id: requestId,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    };
  }

  return { handleRequest, snapshotLoader, abortAll, registerController, cancelRequest };
}

/**
 * Pure JSON-RPC 2.0 MCP message handler for hypergit.
 */
export async function handleMcpMessage(
  raw: unknown,
  context: McpHandlerContext = {}
): Promise<JsonRpcResponse | null> {
  const { handleRequest } = createMcpRequestHandler({
    repoPath: context.defaults?.repoPath,
    demo: context.defaults?.demo,
    snapshotLoader: context.snapshotLoader,
    sendNotification: context.onProgress
      ? (msg) => {
          const notification = msg as {
            method?: string;
            params?: {
              progressToken?: string | number;
              progress?: number;
              total?: number;
              message?: string;
            };
          };
          if (
            notification.method === 'notifications/progress' &&
            notification.params?.progressToken !== undefined
          ) {
            context.onProgress?.(
              notification.params.progressToken,
              notification.params.progress ?? 0,
              notification.params.total ?? 0,
              notification.params.message ?? ''
            );
          }
        }
      : undefined
  });

  return handleRequest(raw, context.signal);
}

function sendMessage(output: Writable, msg: unknown): void {
  output.write(`${JSON.stringify(msg)}\n`);
}

/**
 * Starts the newline-delimited JSON-RPC 2.0 MCP stdio server.
 * Diagnostics must go to stderr so stdout remains strictly JSON-RPC frames.
 */
export function startMcpServer(defaults: StartMcpServerOptions = {}): Promise<void> {
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const stderr = defaults.stderr ?? process.stderr;
  const { handleRequest, abortAll, registerController, cancelRequest } = createMcpRequestHandler({
    ...defaults,
    sendNotification: (msg) => sendMessage(output, msg)
  });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let dispatchChain: Promise<void> = Promise.resolve();

  const lifecycle = createMcpLifecycle({
    serviceName: 'hypergit-mcp',
    rl,
    stderr,
    shutdownTimeoutMs: defaults.shutdownTimeoutMs,
    waitForDrain: async () => {
      await dispatchChain;
    },
    onForceShutdown: () => {
      abortAll('Shutdown deadline reached');
    }
  });

  if (defaults.registerSignals !== false) {
    lifecycle.attachSignals();
  }

  rl.on('line', (line) => {
    if (lifecycle.isShuttingDown()) return;

    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      dispatchChain = dispatchChain.then(() => {
        sendMessage(output, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' }
        });
      });
      return;
    }

    // Handle cancellation notifications immediately so in-flight requests can be aborted.
    let preRegisteredController: AbortController | undefined;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const req = parsed as Partial<JsonRpcRequest>;
      const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
      if (req.jsonrpc === '2.0' && req.method === 'notifications/cancelled' && !hasId) {
        cancelRequest(req.params?.requestId, req.params?.reason);
        return;
      }
      if (req.jsonrpc === '2.0' && req.method === 'tools/call' && hasId && isValidRequestId(req.id)) {
        preRegisteredController = registerController(req.id ?? null).controller;
      }
    }

    dispatchChain = dispatchChain.then(async () => {
      let response: JsonRpcResponse | null;
      try {
        response = await handleRequest(parsed, preRegisteredController?.signal);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        response = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message }
        };
      }

      if (response !== null) {
        sendMessage(output, response);
      }
    });
  });

  return new Promise<void>((resolveDone) => {
    rl.once('close', () => {
      lifecycle.detachSignals();
      void dispatchChain.finally(() => {
        abortAll('Transport closed');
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
