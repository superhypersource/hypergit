import { useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { HyperActionName, RepoSnapshot } from '../core/types';
import { CopyCodeBlock, formatCliCommand } from './CopyCodeBlock';
import { McpIcon } from './Icons';
import { Badge, Button, Panel } from './ui';

interface McpConsoleViewProps {
  repo: RepoSnapshot;
  selectedAction: HyperActionName;
  onSelectAction: (action: HyperActionName) => void;
  selectedSha: string;
}

const ACTION_CATALOG: { id: HyperActionName; cli: string; mcp: string; desc: string }[] = [
  {
    id: 'inspect_repo',
    cli: 'hypergit inspect --json',
    mcp: 'hypergit_inspect_repo',
    desc: 'HEAD, branches, license, and working tree status'
  },
  {
    id: 'visual_diff',
    cli: 'hypergit diff <rev> --tui',
    mcp: 'hypergit_visual_diff',
    desc: 'Structured hunk diff and file statistics'
  },
  {
    id: 'branch_graph',
    cli: 'hypergit graph --tui',
    mcp: 'hypergit_branch_graph',
    desc: 'Deterministic topological DAG lane graph'
  },
  {
    id: 'pr_review',
    cli: 'hypergit pr-review --json',
    mcp: 'hypergit_pr_review',
    desc: 'Risk matrix, blast radius, and automated PR gates'
  },
  {
    id: 'secret_check',
    cli: 'hypergit secret-check --json',
    mcp: 'hypergit_secret_check',
    desc: 'Shannon entropy and pattern leak scanner'
  }
];

export function McpConsoleView({
  repo,
  selectedAction,
  onSelectAction,
  selectedSha
}: McpConsoleViewProps) {
  const [outputTab, setOutputTab] = useState<'tui' | 'mcp' | 'agents'>('mcp');
  const [agentTarget, setAgentTarget] = useState<'opencode' | 'REA' | 'Gemini CLI'>('opencode');

  const result = useMemo(
    () => executeHyperAction(repo, selectedAction, { rev: selectedSha.slice(0, 7) }),
    [repo, selectedAction, selectedSha]
  );

  const mcpRequestJson = useMemo(
    () =>
      JSON.stringify(
        {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: {
            name: result.mcpTool,
            arguments:
              selectedAction === 'visual_diff' || selectedAction === 'secret_check'
                ? { rev: selectedSha.slice(0, 7), demo: true }
                : { demo: true }
          }
        },
        null,
        2
      ),
    [result.mcpTool, selectedAction, selectedSha]
  );

  const mcpResponseJson = useMemo(
    () =>
      JSON.stringify(
        {
          jsonrpc: '2.0',
          id: 42,
          result: {
            content: [{ type: 'text', text: result.tuiText }],
            structuredContent: result.data
          }
        },
        null,
        2
      ),
    [result]
  );

  const agentConfigSnippet = useMemo(() => {
    const serverEntry = {
      command: 'npx',
      args: ['@superhypersource/hypergit', 'mcp', '--repo', '.']
    };
    if (agentTarget === 'opencode') {
      return JSON.stringify({ mcp: { hypergit: { type: 'local', ...serverEntry } } }, null, 2);
    }
    if (agentTarget === 'REA') {
      return JSON.stringify({ tools: { mcpServers: { hypergit: serverEntry } } }, null, 2);
    }
    return JSON.stringify({ mcpServers: { hypergit: serverEntry } }, null, 2);
  }, [agentTarget]);

  const publicCliCommand = useMemo(
    () => formatCliCommand(result.cliCommand),
    [result.cliCommand]
  );

  return (
    <div className="hg-panel-scroll">
      <div className="hg-container">
        <Panel layout="row">
          <div>
            <div className="hg-row">
              <McpIcon size={16} />
              <span className="hg-title-lg">Agent &amp; MCP Native Parity Console</span>
            </div>
            <div className="hg-copy-sm hg-mt-4">
              Every Git action executes through the shared HyperGit engine—identical across the
              Web UI, Node CLI, and stdio MCP server for{' '}
              <span className="mono">opencode</span>, <span className="mono">REA</span>, and{' '}
              <span className="mono">Gemini CLI</span>.
            </div>
          </div>

          <div className="hg-row-sm">
            <Badge variant="emerald" size="xs" pill>
              stdio JSON-RPC 2.0
            </Badge>
            <span className="mono hg-copy-xs">{result.executionMs}ms</span>
          </div>
        </Panel>

        <div className="hg-two-col">
          <Panel>
            <div className="hg-pane-title hg-section-heading">5 Native Git Actions</div>
            <div className="hg-stack-md">
              {ACTION_CATALOG.map((item) => {
                const active = item.id === selectedAction;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`hg-action-card ${active ? 'active' : ''}`}
                    onClick={() => onSelectAction(item.id)}
                  >
                    <div className="hg-row-between hg-row-wrap">
                      <span className="mono hg-fw-bold hg-tone-cyan">{item.mcp}</span>
                      <span className="mono hg-copy-xs">$ {item.cli}</span>
                    </div>
                    <div className="hg-copy-sm hg-mt-4">{item.desc}</div>
                  </button>
                );
              })}
            </div>
          </Panel>

          <Panel layout="stack">
            <div className="hg-row-between hg-row-wrap">
              <div className="hg-nav-tabs">
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'mcp' ? 'active' : ''}`}
                  onClick={() => setOutputTab('mcp')}
                >
                  MCP JSON-RPC
                </button>
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'tui' ? 'active' : ''}`}
                  onClick={() => setOutputTab('tui')}
                >
                  CLI / TUI Output
                </button>
                <button
                  type="button"
                  className={`hg-nav-tab ${outputTab === 'agents' ? 'active' : ''}`}
                  onClick={() => setOutputTab('agents')}
                >
                  Agent Configs
                </button>
              </div>
              <CopyCodeBlock
                variant="inline"
                text={publicCliCommand}
                label="CLI command"
              />
            </div>

            {outputTab === 'tui' && (
              <CopyCodeBlock label="CLI / TUI Output" text={result.tuiText} />
            )}

            {outputTab === 'mcp' && (
              <div className="hg-stack">
                <CopyCodeBlock
                  label="Request (stdin → hypergit mcp)"
                  text={mcpRequestJson}
                />
                <CopyCodeBlock
                  label="Response (stdout structuredContent)"
                  text={mcpResponseJson}
                  maxHeight={280}
                />
              </div>
            )}

            {outputTab === 'agents' && (
              <div className="hg-stack">
                <div className="hg-row-sm hg-row-wrap">
                  {(['opencode', 'REA', 'Gemini CLI'] as const).map((agent) => (
                    <Button
                      key={agent}
                      active={agentTarget === agent}
                      onClick={() => setAgentTarget(agent)}
                    >
                      {agent}
                    </Button>
                  ))}
                </div>
                <CopyCodeBlock
                  label={`${agentTarget} MCP Config`}
                  text={agentConfigSnippet}
                />
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
