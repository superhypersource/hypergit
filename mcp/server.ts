#!/usr/bin/env node
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type JSONRPCMessage
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { createSnapshotLoader, type SnapshotLoader } from '../cli/gitLoader.js';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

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
  }
];

const TOOL_TO_ACTION: Record<string, HyperActionName> = {
  hypergit_inspect_repo: 'inspect_repo',
  hypergit_visual_diff: 'visual_diff',
  hypergit_branch_graph: 'branch_graph',
  hypergit_pr_review: 'pr_review',
  hypergit_secret_check: 'secret_check'
};

const schemaValidator = new AjvJsonSchemaValidator();
const toolValidators = new Map(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, schemaValidator.getValidator(tool.inputSchema)])
);

export interface HypergitMcpDefaults {
  repoPath?: string;
  demo?: boolean;
  snapshotLoader?: SnapshotLoader;
}

function isValidRequestId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));
}

function errorFrame(id: string | number | null, code: number, message: string): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message }
  } as unknown as JSONRPCMessage;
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

  if (record.method === 'initialize' && (record.params === undefined || record.params === null)) {
    normalized.params = {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcp-client', version: '0.0.0' }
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

export function createMcpServer(defaults: HypergitMcpDefaults = {}): Server {
  const snapshotLoader = defaults.snapshotLoader ?? createSnapshotLoader();
  const pinnedRepoPath = defaults.repoPath ? resolve(defaults.repoPath) : undefined;

  const server = new Server(
    {
      name: 'hypergit-mcp',
      version: '0.1.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOL_DEFINITIONS
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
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

    const params: ActionParams = {
      rev: typeof toolArgs.rev === 'string' ? toolArgs.rev : undefined,
      file: typeof toolArgs.file === 'string' ? toolArgs.file : undefined,
      limit: typeof toolArgs.limit === 'number' ? toolArgs.limit : undefined,
      base: typeof toolArgs.base === 'string' ? toolArgs.base : undefined,
      head: typeof toolArgs.head === 'string' ? toolArgs.head : undefined,
      stagedOnly: typeof toolArgs.stagedOnly === 'boolean' ? toolArgs.stagedOnly : undefined,
      snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined
    };

    const effectiveRepoPath =
      pinnedRepoPath ?? (typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : undefined);
    const effectiveDemo =
      pinnedRepoPath !== undefined
        ? false
        : typeof toolArgs.demo === 'boolean'
          ? toolArgs.demo
          : Boolean(defaults.demo);

    const snapshot = await snapshotLoader.load({
      repoPath: effectiveRepoPath,
      demo: effectiveDemo,
      stagedOnly: params.stagedOnly,
      base: params.base,
      head: params.head
    });
    const result = executeHyperAction(snapshot, action, params);

    return {
      content: [{ type: 'text' as const, text: result.tuiText }],
      structuredContent: result as unknown as Record<string, unknown>
    };
  });

  return server;
}

export async function startMcpServer(defaults: HypergitMcpDefaults = {}): Promise<void> {
  const server = createMcpServer(defaults);
  const sdkInput = new PassThrough();
  const transport = new StdioServerTransport(sdkInput, process.stdout);

  const pendingResponses = new Map<string | number, () => void>();
  const rawSend = transport.send.bind(transport);
  transport.send = async (message: JSONRPCMessage) => {
    await rawSend(message);
    if ('id' in message && isValidRequestId(message.id)) {
      const done = pendingResponses.get(message.id);
      if (done) {
        pendingResponses.delete(message.id);
        done();
      }
    }
  };

  await server.connect(transport);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        await rawSend(errorFrame(null, ErrorCode.ParseError, 'Parse error: invalid JSON-RPC payload'));
        continue;
      }

      const frame = normalizeFrame(parsed);
      if (frame.kind === 'error') {
        await rawSend(frame.response);
        continue;
      }

      if (frame.kind === 'notification') {
        sdkInput.write(`${JSON.stringify(frame.message)}\n`);
        await Promise.resolve();
        continue;
      }

      const donePromise = new Promise<void>((resolveDone) => {
        pendingResponses.set(frame.id, resolveDone);
      });
      sdkInput.write(`${JSON.stringify(frame.message)}\n`);
      await donePromise;
    }
  } finally {
    sdkInput.end();
    await server.close();
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const demo = process.argv.includes('--demo');
  const repoIdx = process.argv.indexOf('--repo');
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : undefined;
  void startMcpServer({ demo, repoPath });
}
