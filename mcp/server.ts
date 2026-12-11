#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { createSnapshotLoader } from '../cli/gitLoader.js';
import { createMcpLifecycle, type McpLifecycle } from '../cli/lifecycle.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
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

export interface StartMcpServerOptions {
  repoPath?: string;
  demo?: boolean;
  input?: NodeJS.ReadableStream;
  output?: Pick<NodeJS.WriteStream, 'write'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  shutdownTimeoutMs?: number | string;
  registerSignals?: boolean;
}

export function startMcpServer(defaults: StartMcpServerOptions = {}): McpLifecycle {
  const snapshotLoader = createSnapshotLoader();
  const input = defaults.input ?? process.stdin;
  const output = defaults.output ?? process.stdout;
  const stderr = defaults.stderr ?? process.stderr;
  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  const writeMessage = (msg: unknown): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  const lifecycle = createMcpLifecycle({
    serviceName: 'hypergit-mcp',
    rl,
    stderr,
    shutdownTimeoutMs: defaults.shutdownTimeoutMs,
    waitForDrain: async () => {
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    }
  });

  if (defaults.registerSignals !== false) {
    lifecycle.attachSignals();
  }

  rl.on('close', () => {
    lifecycle.detachSignals();
  });

  rl.on('line', (line) => {
    if (lifecycle.isShuttingDown()) return;

    const trimmed = line.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' }
      });
      return;
    }

    if (req.method === 'notifications/initialized') {
      return;
    }

    if (req.method === 'ping') {
      writeMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {}
      });
      return;
    }

    if (req.method === 'initialize') {
      writeMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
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

    if (req.method === 'tools/list') {
      writeMessage({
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

      if (!action) {
        writeMessage({
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Unknown MCP tool: ${toolName}` }]
          }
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
        snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined
      };

      const requestId = req.id ?? null;
      const task = snapshotLoader
        .load({
          repoPath: typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath,
          demo: typeof toolArgs.demo === 'boolean' ? toolArgs.demo : defaults.demo,
          stagedOnly: params.stagedOnly,
          base: params.base,
          head: params.head
        })
        .then((snapshot) => {
          const result = executeHyperAction(snapshot, action, params);
          writeMessage({
            jsonrpc: '2.0',
            id: requestId,
            result: {
              content: [{ type: 'text', text: result.tuiText }],
              structuredContent: result
            }
          });
        })
        .catch((err: unknown) => {
          writeMessage({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: (err as Error).message }
          });
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
      return;
    }

    if (req.id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      });
    }
  });

  return lifecycle;
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const demo = process.argv.includes('--demo');
  const repoIdx = process.argv.indexOf('--repo');
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : undefined;
  startMcpServer({ demo, repoPath });
}
