#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, resolve, sep } from 'node:path';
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
export const DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 4;
export const DEFAULT_MAX_QUEUED_TOOL_CALLS = 32;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface StartMcpServerOptions {
  repoPath?: string;
  demo?: boolean;
  allowedRoots?: string[];
  maxConcurrentToolCalls?: number;
  maxQueuedToolCalls?: number;
  snapshotLoader?: SnapshotLoader;
  input?: Readable;
  output?: Writable;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  shutdownTimeoutMs?: number | string;
  registerSignals?: boolean;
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

function requestKey(id: string | number | null): string {
  return JSON.stringify(id);
}

function makeToolError(id: string | number | null, message: string, structuredContent?: unknown): JsonRpcResponse {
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

export interface McpServerDefaults {
  repoPath?: string;
  demo?: boolean;
  allowedRoots?: string[];
  maxConcurrentToolCalls?: number;
  maxQueuedToolCalls?: number;
  snapshotLoader?: SnapshotLoader;
  sendNotification?: (msg: unknown) => void;
}

function resolvePositiveIntOption(
  explicit: number | undefined,
  envValue: string | undefined,
  fallback: number,
  allowZero = false
): number {
  const minVal = allowZero ? 0 : 1;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= minVal) {
    return Math.floor(explicit);
  }
  if (envValue !== undefined && envValue.trim().length > 0) {
    const parsed = Number(envValue);
    if (Number.isFinite(parsed) && parsed >= minVal) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

function resolveConfiguredRoots(defaults: McpServerDefaults): string[] {
  if (defaults.allowedRoots && defaults.allowedRoots.length > 0) {
    return defaults.allowedRoots.filter((r) => r.trim().length > 0);
  }
  const envRoots = process.env.HYPERGIT_MCP_ALLOWED_ROOTS;
  if (envRoots && envRoots.trim().length > 0) {
    const parsed = envRoots
      .split(delimiter)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parsed.length > 0) {
      return parsed;
    }
  }
  if (defaults.repoPath && defaults.repoPath.trim().length > 0) {
    return [defaults.repoPath];
  }
  return [process.cwd(), tmpdir()];
}

function isPathWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  return canonicalTarget.startsWith(rootPrefix);
}

async function validateRepoPathAgainstRoots(
  rawRepoPath: string,
  configuredRoots: string[]
): Promise<{ ok: true; resolvedPath: string } | { ok: false; message: string }> {
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(resolve(rawRepoPath));
  } catch {
    return {
      ok: false,
      message: `Invalid repoPath "${rawRepoPath}": path does not exist or cannot be resolved.`
    };
  }

  const canonicalRoots: string[] = [];
  for (const root of configuredRoots) {
    try {
      canonicalRoots.push(await realpath(resolve(root)));
    } catch {
      // Skip non-existent allowed roots
    }
  }

  if (canonicalRoots.length === 0) {
    return {
      ok: false,
      message: 'Forbidden repoPath: no valid allowed MCP roots are configured.'
    };
  }

  for (const root of canonicalRoots) {
    if (isPathWithinRoot(canonicalTarget, root)) {
      return { ok: true, resolvedPath: canonicalTarget };
    }
  }

  return {
    ok: false,
    message: `Forbidden repoPath "${rawRepoPath}": path resolves outside allowed MCP roots.`
  };
}

interface QueuedToolCall {
  key: string;
  controller: AbortController;
  grant: () => void;
  reject: (err: Error) => void;
}

export function createMcpRequestHandler(defaults: McpServerDefaults = {}) {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const activeRequests = new Map<string, AbortController>();
  const configuredRoots = resolveConfiguredRoots(defaults);
  const maxConcurrentToolCalls = resolvePositiveIntOption(
    defaults.maxConcurrentToolCalls,
    process.env.HYPERGIT_MCP_MAX_CONCURRENCY,
    DEFAULT_MAX_CONCURRENT_TOOL_CALLS
  );
  const maxQueuedToolCalls = resolvePositiveIntOption(
    defaults.maxQueuedToolCalls,
    process.env.HYPERGIT_MCP_MAX_QUEUE,
    DEFAULT_MAX_QUEUED_TOOL_CALLS,
    true
  );
  let inFlightToolCalls = 0;
  const toolCallQueue: QueuedToolCall[] = [];

  function abortAll(reason = 'Transport closed'): void {
    while (toolCallQueue.length > 0) {
      const queued = toolCallQueue.shift()!;
      queued.controller.abort(reason);
      const err = new Error(reason);
      err.name = 'AbortError';
      queued.reject(err);
    }
    for (const controller of activeRequests.values()) {
      controller.abort(reason);
    }
    activeRequests.clear();
  }

  function releaseToolSlot(): void {
    while (toolCallQueue.length > 0) {
      const next = toolCallQueue.shift()!;
      if (!next.controller.signal.aborted) {
        next.grant();
        return;
      }
    }
    inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
  }

  function acquireToolSlot(
    key: string,
    controller: AbortController
  ): 'acquired' | 'overflow' | Promise<'acquired'> {
    if (inFlightToolCalls < maxConcurrentToolCalls) {
      inFlightToolCalls += 1;
      return 'acquired';
    }
    if (toolCallQueue.length >= maxQueuedToolCalls) {
      return 'overflow';
    }
    return new Promise<'acquired'>((resolveGrant, rejectGrant) => {
      const entry: QueuedToolCall = {
        key,
        controller,
        grant: () => {
          controller.signal.removeEventListener('abort', onAbort);
          resolveGrant('acquired');
        },
        reject: (err: Error) => {
          controller.signal.removeEventListener('abort', onAbort);
          rejectGrant(err);
        }
      };

      const onAbort = () => {
        const idx = toolCallQueue.indexOf(entry);
        if (idx !== -1) {
          toolCallQueue.splice(idx, 1);
        }
        const err = new Error(
          typeof controller.signal.reason === 'string'
            ? controller.signal.reason
            : 'Request cancelled'
        );
        err.name = 'AbortError';
        rejectGrant(err);
      };

      controller.signal.addEventListener('abort', onAbort, { once: true });
      toolCallQueue.push(entry);
    });
  }

  async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (typeof req !== 'object' || req === null || Array.isArray(req)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      };
    }

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      };
    }

    if (req.method === 'notifications/initialized') {
      return null;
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
      return null;
    }

    const requestId = req.id ?? null;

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
      const toolName = String(req.params?.name ?? '');
      const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const action = TOOL_TO_ACTION[toolName];

      if (!action) {
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32602, message: `Unknown MCP tool: ${toolName}` }
        };
      }

      if (toolArgs.repoPath !== undefined && (typeof toolArgs.repoPath !== 'string' || !toolArgs.repoPath.trim())) {
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32602, message: 'Invalid "repoPath": expected a non-empty string.' }
        };
      }

      const rawRepoPath = typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath;
      const demo = typeof toolArgs.demo === 'boolean' ? toolArgs.demo : Boolean(defaults.demo);

      let repoPath = rawRepoPath;
      if (!demo && rawRepoPath !== undefined) {
        const validatedPath = await validateRepoPathAgainstRoots(rawRepoPath, configuredRoots);
        if (!validatedPath.ok) {
          return {
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32602, message: validatedPath.message }
          };
        }
        repoPath = validatedPath.resolvedPath;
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

      const slotOutcome = acquireToolSlot(key, controller);
      if (slotOutcome === 'overflow') {
        activeRequests.delete(key);
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32001,
            message: `Server busy: tools/call concurrency (${maxConcurrentToolCalls}) and queue cap (${maxQueuedToolCalls}) exceeded.`
          }
        };
      }

      if (slotOutcome !== 'acquired') {
        try {
          await slotOutcome;
        } catch (err: unknown) {
          activeRequests.delete(key);
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            return null;
          }
          return {
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
          };
        }
      }

      const emitProgress = (progress: number, total: number, message: string): void => {
        if (progressToken === undefined || controller.signal.aborted || !defaults.sendNotification) return;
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

      try {
        if (controller.signal.aborted) {
          return null;
        }

        if (isWriteAction(action)) {
          if (demo) {
            return makeToolError(
              requestId,
              `Write tool "${toolName}" is not permitted while demo mode is active.`
            );
          }

          const validated = validateWriteToolArgs(action, toolArgs);
          if (!validated.ok) {
            return makeToolError(requestId, validated.error);
          }

          emitProgress(0, 2, `Executing ${toolName}`);
          const outcome = await executeGitWriteAction(action, validated.params, {
            repoPath,
            demo: false,
            snapshotLoader
          });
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

        const snapshot = await snapshotLoader.load({
          repoPath,
          demo,
          stagedOnly: params.stagedOnly,
          base: params.base,
          head: params.head,
          rev: params.rev,
          limit: params.limit,
          runChecks: action === 'pr_review',
          signal: controller.signal
        });
        if (controller.signal.aborted) {
          return null;
        }
        emitProgress(1, 2, `Executing ${toolName}`);
        const result = executeHyperAction(snapshot, action, params);
        if (controller.signal.aborted) {
          return null;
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
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return null;
        }
        return {
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
        };
      } finally {
        activeRequests.delete(key);
        releaseToolSlot();
      }
    }

    if (req.id !== undefined) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      };
    }

    return null;
  }

  return { handleRequest, snapshotLoader, abortAll };
}

function sendMessage(output: Writable, msg: unknown): void {
  output.write(`${JSON.stringify(msg)}\n`);
}

export function startMcpServer(defaults: StartMcpServerOptions = {}): Promise<void> {
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const stderr = defaults.stderr ?? process.stderr;
  const { handleRequest, abortAll } = createMcpRequestHandler({
    ...defaults,
    sendNotification: (msg) => sendMessage(output, msg)
  });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const pendingTasks = new Set<Promise<void>>();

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

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendMessage(output, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' }
      });
      return;
    }

    const task = handleRequest(req).then((response) => {
      if (response !== null) {
        sendMessage(output, response);
      }
    });

    pendingTasks.add(task);
    void task.finally(() => {
      pendingTasks.delete(task);
    });
  });

  return new Promise<void>((resolveDone) => {
    rl.once('close', () => {
      lifecycle.detachSignals();
      void Promise.allSettled([...pendingTasks]).then(() => {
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
  const allowedRoots: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--allow-root' && i + 1 < process.argv.length) {
      allowedRoots.push(process.argv[i + 1]);
      i++;
    }
  }
  startMcpServer({
    demo,
    repoPath,
    ...(allowedRoots.length > 0 ? { allowedRoots } : {})
  });
}
