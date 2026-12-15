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
  },
  {
    name: 'hypergit_fetch',
    description: 'Fetch updates from a configured Git remote (disallowed in demo mode).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        remote: { type: 'string', description: 'Optional remote name (defaults to upstream or origin).' },
        branch: { type: 'string', description: 'Optional remote branch name to fetch.' },
        prune: { type: 'boolean', description: 'Prune deleted remote-tracking references.' },
        tags: { type: 'boolean', description: 'Fetch tags from the remote.' }
      }
    }
  },
  {
    name: 'hypergit_pull',
    description:
      'Pull updates from a Git remote using fast-forward-only (--ff-only) by default (disallowed in demo mode).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        remote: { type: 'string', description: 'Optional remote name (defaults to upstream or origin).' },
        branch: { type: 'string', description: 'Optional remote branch name to pull.' },
        ffOnly: {
          type: 'boolean',
          description: 'Enforce fast-forward-only merge (defaults to true).'
        }
      }
    }
  },
  {
    name: 'hypergit_push',
    description:
      'Push local commits to a Git remote, optionally setting upstream tracking for unpublished branches (force-push rejected).',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON_REPO_PROPERTIES,
        remote: { type: 'string', description: 'Optional remote name (defaults to upstream or origin).' },
        branch: { type: 'string', description: 'Optional branch name to push (defaults to HEAD branch).' },
        setUpstream: {
          type: 'boolean',
          description: 'Pass --set-upstream (-u) to publish an untracked local branch.'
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
  hypergit_branch: 'branch',
  hypergit_fetch: 'fetch',
  hypergit_pull: 'pull',
  hypergit_push: 'push'
};

const WRITE_ACTIONS = new Set<HyperActionName>([
  'stage',
  'unstage',
  'commit',
  'branch',
  'fetch',
  'pull',
  'push'
]);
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

  if (action === 'fetch' || action === 'pull' || action === 'push') {
    if (toolArgs.force === true) {
      return {
        ok: false,
        error:
          'Force-push flags (--force, -f, --force-with-lease) are rejected by default to prevent destructive remote history rewrites.'
      };
    }
    if (toolArgs.remote !== undefined && (typeof toolArgs.remote !== 'string' || !toolArgs.remote.trim())) {
      return { ok: false, error: `Invalid "remote" argument for hypergit_${action}: expected a non-empty string.` };
    }
    if (toolArgs.branch !== undefined && (typeof toolArgs.branch !== 'string' || !toolArgs.branch.trim())) {
      return { ok: false, error: `Invalid "branch" argument for hypergit_${action}: expected a non-empty string.` };
    }
    if (toolArgs.prune !== undefined && typeof toolArgs.prune !== 'boolean') {
      return { ok: false, error: `Invalid "prune" argument for hypergit_${action}: expected a boolean.` };
    }
    if (toolArgs.tags !== undefined && typeof toolArgs.tags !== 'boolean') {
      return { ok: false, error: `Invalid "tags" argument for hypergit_${action}: expected a boolean.` };
    }
    if (toolArgs.ffOnly !== undefined && typeof toolArgs.ffOnly !== 'boolean') {
      return { ok: false, error: `Invalid "ffOnly" argument for hypergit_${action}: expected a boolean.` };
    }
    if (toolArgs.setUpstream !== undefined && typeof toolArgs.setUpstream !== 'boolean') {
      return { ok: false, error: `Invalid "setUpstream" argument for hypergit_${action}: expected a boolean.` };
    }
    return {
      ok: true,
      params: {
        remote: typeof toolArgs.remote === 'string' ? toolArgs.remote.trim() : undefined,
        branch: typeof toolArgs.branch === 'string' ? toolArgs.branch.trim() : undefined,
        prune: typeof toolArgs.prune === 'boolean' ? toolArgs.prune : undefined,
        tags: typeof toolArgs.tags === 'boolean' ? toolArgs.tags : undefined,
        ffOnly: typeof toolArgs.ffOnly === 'boolean' ? toolArgs.ffOnly : undefined,
        setUpstream: typeof toolArgs.setUpstream === 'boolean' ? toolArgs.setUpstream : undefined
      }
    };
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
  snapshotLoader?: SnapshotLoader;
  sendNotification?: (msg: unknown) => void;
}

export function createMcpRequestHandler(defaults: McpServerDefaults = {}) {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const activeRequests = new Map<string, AbortController>();

  function abortAll(reason = 'Transport closed'): void {
    for (const controller of activeRequests.values()) {
      controller.abort(reason);
    }
    activeRequests.clear();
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

      const repoPath = typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath;
      const demo = typeof toolArgs.demo === 'boolean' ? toolArgs.demo : Boolean(defaults.demo);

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

      if (isWriteAction(action)) {
        activeRequests.delete(key);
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

        try {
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
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
          };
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
  startMcpServer({ demo, repoPath });
}
