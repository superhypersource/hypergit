#!/usr/bin/env node
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  SetLevelRequestSchema,
  type JSONRPCMessage
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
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

export interface McpServerDefaults {
  repoPath?: string;
  demo?: boolean;
  snapshotLoader?: SnapshotLoader;
  sendNotification?: (msg: unknown) => void;
}

export type HypergitMcpDefaults = McpServerDefaults;

export interface StartMcpServerOptions extends McpServerDefaults {
  input?: Readable;
  output?: Writable;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  shutdownTimeoutMs?: number | string;
  registerSignals?: boolean;
}

const COMMON_REPO_PROPERTIES = {
  repoPath: { type: 'string', description: 'Optional local path to a Git repository.' },
  demo: { type: 'boolean', description: 'Use built-in superhypersource/hypergit demo dataset.' }
} as const;

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'hypergit_inspect_repo',
    description: 'Inspect repository HEAD, active branches, license, and dirty working tree files.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_visual_diff',
    description: 'Return structured file/hunk diff and TUI summary for a revision or file.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES,
        rev: { type: 'string', description: 'Commit SHA prefix or branch ref.' },
        file: { type: 'string', description: 'Optional file path filter.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_branch_graph',
    description: 'Compute deterministic topological DAG branch lanes and commit graph.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES,
        limit: { type: 'number', description: 'Maximum commit nodes to return.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_pr_review',
    description: 'Evaluate PR blast radius, automated gates, secret safety, and merge readiness.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES,
        base: { type: 'string', description: 'Base branch ref.' },
        head: { type: 'string', description: 'Head branch ref.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_secret_check',
    description: 'Scan commit diff or provided code snippet for leaked tokens and high-entropy secrets.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES,
        rev: { type: 'string', description: 'Optional commit SHA prefix to scan.' },
        snippet: { type: 'string', description: 'Optional inline text snippet to scan.' },
        stagedOnly: { type: 'boolean', description: 'Restrict check to staged changes.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_stage',
    description: 'Stage local file changes into the Git index (disallowed in demo mode).',
    inputSchema: {
      type: 'object' as const,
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
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_unstage',
    description: 'Unstage file changes from the Git index (disallowed in demo mode).',
    inputSchema: {
      type: 'object' as const,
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
      },
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_commit',
    description:
      'Run mandatory pre-commit secret scan on staged changes and create a local Git commit if clean.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...COMMON_REPO_PROPERTIES,
        message: { type: 'string', description: 'Commit message (required, non-empty).' }
      },
      required: ['message'],
      additionalProperties: false
    }
  },
  {
    name: 'hypergit_branch',
    description: 'List, create, checkout, or safely delete (-d) local Git branches.',
    inputSchema: {
      type: 'object' as const,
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
      },
      additionalProperties: false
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

const schemaValidator = new AjvJsonSchemaValidator();
const toolValidators = new Map(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, schemaValidator.getValidator(tool.inputSchema)])
);

function isWriteAction(action: HyperActionName): action is HyperWriteActionName {
  return WRITE_ACTIONS.has(action);
}

function isValidRequestId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));
}

function requestKey(id: string | number | null): string {
  return JSON.stringify(id);
}

function errorFrame(id: string | number | null, code: number, message: string): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message }
  } as unknown as JSONRPCMessage;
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

function normalizeFrame(raw: unknown):
  | { kind: 'error'; response: JSONRPCMessage }
  | { kind: 'notification'; message: JSONRPCMessage }
  | { kind: 'request'; id: string | number; message: JSONRPCMessage } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      kind: 'error',
      response: errorFrame(null, ErrorCode.InvalidRequest, 'Invalid Request')
    };
  }

  const record = raw as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(record, 'id');

  if (record.jsonrpc !== '2.0' || typeof record.method !== 'string') {
    const id = isValidRequestId(record.id) ? record.id : null;
    return {
      kind: 'error',
      response: errorFrame(id, ErrorCode.InvalidRequest, 'Invalid JSON-RPC 2.0 request')
    };
  }

  if (hasId && !isValidRequestId(record.id)) {
    return {
      kind: 'error',
      response: errorFrame(null, ErrorCode.InvalidRequest, 'Invalid JSON-RPC 2.0 request id')
    };
  }

  const normalized: Record<string, unknown> = {
    jsonrpc: '2.0',
    method: record.method
  };
  if (hasId) {
    normalized.id = record.id;
  }

  if (record.method === 'initialize') {
    const existing =
      typeof record.params === 'object' && record.params !== null && !Array.isArray(record.params)
        ? (record.params as Record<string, unknown>)
        : {};
    normalized.params = {
      protocolVersion:
        typeof existing.protocolVersion === 'string' ? existing.protocolVersion : MCP_PROTOCOL_VERSION,
      capabilities:
        typeof existing.capabilities === 'object' && existing.capabilities !== null
          ? existing.capabilities
          : {},
      clientInfo:
        typeof existing.clientInfo === 'object' && existing.clientInfo !== null
          ? existing.clientInfo
          : { name: 'mcp-client', version: '0.0.0' }
    };
  } else if (record.params !== undefined) {
    normalized.params = record.params;
  }

  if (!hasId) {
    return { kind: 'notification', message: normalized as unknown as JSONRPCMessage };
  }

  return {
    kind: 'request',
    id: record.id as string | number,
    message: normalized as unknown as JSONRPCMessage
  };
}

export function createMcpServer(defaults: McpServerDefaults = {}): Server {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const pinnedRepoPath = defaults.repoPath ? resolve(defaults.repoPath) : undefined;

  const server = new Server(
    {
      name: 'hypergit-mcp',
      version: '0.1.0'
    },
    {
      capabilities: {
        tools: {},
        logging: {}
      }
    }
  );

  server.setRequestHandler(SetLevelRequestSchema, async () => ({}));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOL_DEFINITIONS
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const action = TOOL_TO_ACTION[toolName];

    if (!action) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown MCP tool: ${toolName}`);
    }

    const rawArgs = request.params.arguments;
    if (
      rawArgs !== undefined &&
      (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
    ) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for ${toolName}: expected an object`);
    }

    const toolArgs = (rawArgs ?? {}) as Record<string, unknown>;
    const validator = toolValidators.get(toolName);
    if (validator) {
      const validation = validator(toolArgs);
      if (!validation.valid) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid arguments for ${toolName}: ${validation.errorMessage ?? 'schema validation failed'}`
        );
      }
    }

    // Enforce --repo pinning: callers cannot escape a pinned repository or switch to demo mode.
    if (pinnedRepoPath !== undefined) {
      if (typeof toolArgs.repoPath === 'string' && resolve(toolArgs.repoPath) !== pinnedRepoPath) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Cannot override pinned --repo path (${pinnedRepoPath}) with "${toolArgs.repoPath}".`
        );
      }
      if (toolArgs.demo === true) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Cannot enable demo mode when server is pinned to --repo (${pinnedRepoPath}).`
        );
      }
    }

    const effectiveRepoPath =
      pinnedRepoPath ?? (typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : undefined);
    const effectiveDemo =
      pinnedRepoPath !== undefined
        ? false
        : typeof toolArgs.demo === 'boolean'
          ? toolArgs.demo
          : Boolean(defaults.demo);

    const rawToken = request.params._meta?.progressToken;
    const progressToken =
      typeof rawToken === 'string' || (typeof rawToken === 'number' && Number.isFinite(rawToken))
        ? rawToken
        : undefined;

    const emitProgress = (progress: number, total: number, message: string): void => {
      if (progressToken === undefined || extra.signal.aborted) return;
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress,
            total,
            message
          }
        })
        .catch(() => {
          // Ignore progress send failures if transport has already closed.
        });
    };

    if (isWriteAction(action)) {
      if (effectiveDemo) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Write tool "${toolName}" is not permitted while demo mode is active.`
            }
          ]
        };
      }

      const validated = validateWriteToolArgs(action, toolArgs);
      if (!validated.ok) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: validated.error }]
        };
      }

      emitProgress(0, 2, `Executing ${toolName}`);
      const outcome = await executeGitWriteAction(action, validated.params, {
        repoPath: effectiveRepoPath,
        demo: false,
        snapshotLoader
      });
      emitProgress(2, 2, `Completed ${toolName}`);
      return {
        ...(outcome.ok ? {} : { isError: true }),
        content: [{ type: 'text' as const, text: outcome.actionResult.tuiText }],
        structuredContent: outcome.actionResult as unknown as Record<string, unknown>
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
      repoPath: effectiveRepoPath,
      demo: effectiveDemo,
      stagedOnly: params.stagedOnly,
      base: params.base,
      head: params.head,
      rev: params.rev,
      limit: params.limit,
      runChecks: action === 'pr_review',
      signal: extra.signal
    });

    if (extra.signal.aborted) {
      throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
    }

    emitProgress(1, 2, `Executing ${toolName}`);
    const result = executeHyperAction(snapshot, action, params);

    if (extra.signal.aborted) {
      throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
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
      ...(isError ? { isError: true } : {}),
      content: [{ type: 'text' as const, text: result.tuiText }],
      structuredContent: result as unknown as Record<string, unknown>
    };
  });

  return server;
}

export function createMcpRequestHandler(defaults: McpServerDefaults = {}) {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const server = createMcpServer({ ...defaults, snapshotLoader });
  const pendingResponses = new Map<string, (response: JsonRpcResponse | null) => void>();

  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message: JSONRPCMessage) {
      if ('id' in message && isValidRequestId(message.id)) {
        const key = requestKey(message.id);
        const resolveResponse = pendingResponses.get(key);
        if (resolveResponse) {
          pendingResponses.delete(key);
          resolveResponse(message as unknown as JsonRpcResponse);
        }
      } else {
        defaults.sendNotification?.(message);
      }
    }
  };

  const connected = server.connect(transport);

  function abortAll(reason = 'Transport closed'): void {
    for (const [key, resolveResponse] of pendingResponses.entries()) {
      const id = JSON.parse(key) as string | number;
      transport.onmessage?.({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: id, reason }
      } as unknown as JSONRPCMessage);
      pendingResponses.delete(key);
      resolveResponse(null);
    }
  }

  async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    await connected;

    const frame = normalizeFrame(req);
    if (frame.kind === 'error') {
      return frame.response as unknown as JsonRpcResponse;
    }

    if (frame.kind === 'notification') {
      const record = frame.message as unknown as { method?: string; params?: { requestId?: unknown } };
      transport.onmessage?.(frame.message);
      if (record.method === 'notifications/cancelled' && record.params?.requestId !== undefined) {
        const key = requestKey(record.params.requestId as string | number | null);
        const resolveResponse = pendingResponses.get(key);
        if (resolveResponse) {
          pendingResponses.delete(key);
          resolveResponse(null);
        }
      }
      await Promise.resolve();
      return null;
    }

    const key = requestKey(frame.id);
    return new Promise<JsonRpcResponse | null>((resolveResponse) => {
      pendingResponses.set(key, resolveResponse);
      transport.onmessage?.(frame.message);
    });
  }

  return { handleRequest, snapshotLoader, abortAll };
}

export async function startMcpServer(defaults: StartMcpServerOptions = {}): Promise<void> {
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const stderr = defaults.stderr ?? process.stderr;

  const server = createMcpServer(defaults);
  const sdkInput = new PassThrough();
  const transport = new StdioServerTransport(sdkInput, output);

  const pendingResponses = new Map<string, () => void>();
  const rawSend = transport.send.bind(transport);
  transport.send = async (message: JSONRPCMessage) => {
    await rawSend(message);
    if ('id' in message && isValidRequestId(message.id)) {
      const key = requestKey(message.id);
      const done = pendingResponses.get(key);
      if (done) {
        pendingResponses.delete(key);
        done();
      }
    }
  };

  await server.connect(transport);

  const rl = createInterface({ input, crlfDelay: Infinity });
  const pendingTasks = new Set<Promise<void>>();
  const queuedItems: Array<{ key?: string; cancelled?: boolean; run: () => Promise<void> }> = [];
  let processingQueue = false;

  const abortAllPending = (reason: string): void => {
    for (const item of queuedItems) {
      item.cancelled = true;
    }
    queuedItems.length = 0;
    for (const [key, done] of pendingResponses.entries()) {
      const requestId = JSON.parse(key) as string | number;
      sdkInput.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId, reason }
        })}\n`
      );
      pendingResponses.delete(key);
      done();
    }
  };

  const waitForAllDrained = async (): Promise<void> => {
    while (processingQueue || queuedItems.length > 0 || pendingTasks.size > 0) {
      if (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      } else {
        drainQueue();
        await Promise.resolve();
      }
    }
  };

  const lifecycle = createMcpLifecycle({
    serviceName: 'hypergit-mcp',
    rl,
    stderr,
    shutdownTimeoutMs: defaults.shutdownTimeoutMs,
    waitForDrain: waitForAllDrained,
    onForceShutdown: () => {
      abortAllPending('Shutdown deadline reached');
    }
  });

  if (defaults.registerSignals !== false) {
    lifecycle.attachSignals();
  }

  const drainQueue = (): void => {
    if (processingQueue) return;
    const next = queuedItems.shift();
    if (!next) return;
    if (next.cancelled) {
      drainQueue();
      return;
    }
    processingQueue = true;
    const task = next
      .run()
      .catch(() => {})
      .finally(() => {
        pendingTasks.delete(task);
        processingQueue = false;
        drainQueue();
      });
    pendingTasks.add(task);
  };

  const enqueue = (run: () => Promise<void>, key?: string): void => {
    queuedItems.push({ key, run });
    drainQueue();
  };

  rl.on('line', (line) => {
    if (lifecycle.isShuttingDown()) return;

    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      enqueue(async () => {
        await rawSend(errorFrame(null, ErrorCode.ParseError, 'Parse error: invalid JSON-RPC payload'));
      });
      return;
    }

    const frame = normalizeFrame(parsed);
    if (frame.kind === 'error') {
      enqueue(async () => {
        await rawSend(frame.response);
      });
      return;
    }

    if (frame.kind === 'notification') {
      const record = frame.message as unknown as { method?: string; params?: { requestId?: unknown } };
      if (record.method === 'notifications/cancelled' && record.params?.requestId !== undefined) {
        const key = requestKey(record.params.requestId as string | number | null);
        // Cancel if still queued before reaching sdkInput.
        const queued = queuedItems.find((item) => item.key === key && !item.cancelled);
        if (queued) {
          queued.cancelled = true;
          return;
        }
        // Forward immediately so the SDK aborts the in-flight request's AbortSignal.
        sdkInput.write(`${JSON.stringify(frame.message)}\n`);
        const done = pendingResponses.get(key);
        if (done) {
          pendingResponses.delete(key);
          done();
        }
        return;
      }

      // Forward other notifications immediately.
      sdkInput.write(`${JSON.stringify(frame.message)}\n`);
      return;
    }

    const key = requestKey(frame.id);
    enqueue(() => {
      const donePromise = new Promise<void>((resolveDone) => {
        pendingResponses.set(key, resolveDone);
      });
      sdkInput.write(`${JSON.stringify(frame.message)}\n`);
      return donePromise;
    }, key);
  });

  await new Promise<void>((resolveDone) => {
    rl.once('close', () => {
      lifecycle.detachSignals();
      void waitForAllDrained().then(async () => {
        abortAllPending('Transport closed');
        sdkInput.end();
        await server.close();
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
  void startMcpServer({ demo, repoPath });
}
