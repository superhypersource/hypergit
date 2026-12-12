#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { executeHyperAction } from '../src/core/engine.js';
import type { ActionParams, HyperActionName } from '../src/core/types.js';
import { createSnapshotLoader, type SnapshotLoader } from '../cli/gitLoader.js';

export const DEFAULT_MCP_MAX_CONCURRENT_CALLS = 4;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 15_000;

export interface McpServerOptions {
  repoPath?: string;
  demo?: boolean;
  maxConcurrentCalls?: number;
  callTimeoutMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  snapshotLoader?: SnapshotLoader;
}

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

export function startMcpServer(defaults: McpServerOptions = {}): void {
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
  const sendMessage = (msg: unknown): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  let inFlightCalls = 0;
  const rl = createInterface({ input, crlfDelay: Infinity });

  rl.on('line', (line) => {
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

    if (req.method === 'notifications/initialized') {
      return;
    }

    if (req.method === 'initialize') {
      sendMessage({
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

      if (!action) {
        sendMessage({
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
        snippet: typeof toolArgs.snippet === 'string' ? toolArgs.snippet : undefined,
        verify: typeof toolArgs.verify === 'boolean' ? toolArgs.verify : undefined
      };

      const requestId = req.id ?? null;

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

      inFlightCalls += 1;
      let settled = false;

      const finish = (payload: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inFlightCalls = Math.max(0, inFlightCalls - 1);
        sendMessage(payload);
      };

      const timer = setTimeout(() => {
        finish({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32002,
            message: `Tool call "${toolName}" timed out after ${callTimeoutMs}ms`
          }
        });
      }, callTimeoutMs);

      void snapshotLoader
        .load({
          repoPath: typeof toolArgs.repoPath === 'string' ? toolArgs.repoPath : defaults.repoPath,
          demo: typeof toolArgs.demo === 'boolean' ? toolArgs.demo : defaults.demo,
          stagedOnly: params.stagedOnly,
          base: params.base,
          head: params.head,
          verify: params.verify
        })
        .then((snapshot) => {
          if (settled) return;
          const result = executeHyperAction(snapshot, action, params);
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
          finish({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: (err as Error).message }
          });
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
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const demo = process.argv.includes('--demo');
  const repoIdx = process.argv.indexOf('--repo');
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : undefined;
  startMcpServer({ demo, repoPath });
}
