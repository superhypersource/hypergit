import { useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { HyperActionName, RepoSnapshot } from '../core/types';
import { McpIcon } from './Icons';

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
      command: 'node',
      args: ['dist-cli/mcp/server.js', '--repo', '.']
    };
    if (agentTarget === 'opencode') {
      return JSON.stringify({ mcp: { hypergit: { type: 'local', ...serverEntry } } }, null, 2);
    }
    if (agentTarget === 'REA') {
      return JSON.stringify({ tools: { mcpServers: { hypergit: serverEntry } } }, null, 2);
    }
    return JSON.stringify({ mcpServers: { hypergit: serverEntry } }, null, 2);
  }, [agentTarget]);

  return (
    <div className="hg-panel-scroll">
      <div className="hg-container">
        <div
          className="hg-card"
          style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12 }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <McpIcon size={16} />
              <span style={{ fontSize: 15, fontWeight: 600 }}>
                Agent &amp; MCP Native Parity Console
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 4 }}>
              Every Git action executes through the shared <span className="mono">src/core/engine.ts</span>{' '}
              runtime—identical across the Web UI, Node CLI, and stdio MCP server for{' '}
              <span className="mono">opencode</span>, <span className="mono">REA</span>, and{' '}
              <span className="mono">Gemini CLI</span>.
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="hg-badge-count ok">stdio JSON-RPC 2.0</span>
            <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
              {result.executionMs}ms
            </span>
          </div>
        </div>

        <div className="hg-two-col">
          <div className="hg-card">
            <div className="hg-pane-title" style={{ marginBottom: 10 }}>
              5 Native Git Actions
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ACTION_CATALOG.map((item) => {
                const active = item.id === selectedAction;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectAction(item.id)}
                    style={{
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: 6,
                      background: active ? 'var(--hg-cyan-soft)' : 'var(--hg-bg-void)',
                      border: `1px solid ${active ? 'var(--hg-cyan)' : 'var(--hg-border-subtle)'}`
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap'
                      }}
                    >
                      <span className="mono" style={{ fontWeight: 700, color: 'var(--hg-cyan)' }}>
                        {item.mcp}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--hg-text-muted)' }}>
                        $ {item.cli}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--hg-text-secondary)', marginTop: 4 }}>
                      {item.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="hg-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8
              }}
            >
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
              <span className="mono" style={{ fontSize: 11, color: 'var(--hg-cyan)' }}>
                $ {result.cliCommand}
              </span>
            </div>

            {outputTab === 'tui' && (
              <pre
                className="hg-pre-terminal hg-scroll-region"
                tabIndex={0}
                role="region"
                aria-label="CLI and TUI output"
              >
                {result.tuiText}
              </pre>
            )}

            {outputTab === 'mcp' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                  <div className="hg-metric-label" style={{ marginBottom: 4 }}>
                    Request (stdin → hypergit mcp)
                  </div>
                  <pre
                    className="hg-pre-terminal hg-scroll-region"
                    tabIndex={0}
                    role="region"
                    aria-label="MCP JSON-RPC request"
                  >
                    {mcpRequestJson}
                  </pre>
                </div>
                <div>
                  <div className="hg-metric-label" style={{ marginBottom: 4 }}>
                    Response (stdout structuredContent)
                  </div>
                  <pre
                    className="hg-pre-terminal hg-scroll-region"
                    tabIndex={0}
                    role="region"
                    aria-label="MCP JSON-RPC response"
                    style={{ maxHeight: 280 }}
                  >
                    {mcpResponseJson}
                  </pre>
                </div>
              </div>
            )}

            {outputTab === 'agents' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(['opencode', 'REA', 'Gemini CLI'] as const).map((agent) => (
                    <button
                      key={agent}
                      type="button"
                      className={`hg-pill-btn ${agentTarget === agent ? 'active' : ''}`}
                      onClick={() => setAgentTarget(agent)}
                    >
                      {agent}
                    </button>
                  ))}
                </div>
                <pre
                  className="hg-pre-terminal hg-scroll-region"
                  tabIndex={0}
                  role="region"
                  aria-label={`${agentTarget} MCP configuration`}
                >
                  {agentConfigSnippet}
                </pre>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
