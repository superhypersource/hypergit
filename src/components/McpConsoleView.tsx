import { useMemo, useState } from 'react';
import { executeHyperAction } from '../core/engine';
import type { HyperActionName, RepoSnapshot } from '../core/types';
import {
  buildMcpToolCallPayload,
  type AgentTarget,
  type McpOutputTab
} from '../core/workbenchState';
import { CopyCodeBlock, formatCliCommand } from './CopyCodeBlock';
import { McpIcon } from './Icons';

interface McpConsoleViewProps {
  repo: RepoSnapshot;
  selectedAction: HyperActionName;
  onSelectAction: (action: HyperActionName) => void;
  selectedSha: string;
  outputTab?: McpOutputTab;
  onOutputTabChange?: (tab: McpOutputTab) => void;
  agentTarget?: AgentTarget;
  onAgentTargetChange?: (target: AgentTarget) => void;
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
  selectedSha,
  outputTab: controlledOutputTab,
  onOutputTabChange,
  agentTarget: controlledAgentTarget,
  onAgentTargetChange
}: McpConsoleViewProps) {
  const [localOutputTab, setLocalOutputTab] = useState<McpOutputTab>('mcp');
  const [localAgentTarget, setLocalAgentTarget] = useState<AgentTarget>('opencode');
  const outputTab = controlledOutputTab ?? localOutputTab;
  const setOutputTab = onOutputTabChange ?? setLocalOutputTab;
  const agentTarget = controlledAgentTarget ?? localAgentTarget;
  const setAgentTarget = onAgentTargetChange ?? setLocalAgentTarget;

  const result = useMemo(
    () => executeHyperAction(repo, selectedAction, { rev: selectedSha.slice(0, 7) }),
    [repo, selectedAction, selectedSha]
  );

  const mcpRequestJson = useMemo(
    () =>
      JSON.stringify(
        buildMcpToolCallPayload(repo, selectedAction, selectedSha, result.mcpTool),
        null,
        2
      ),
    [repo, result.mcpTool, selectedAction, selectedSha]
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
              Every Git action executes through the shared HyperGit engine—identical across the
              Web UI, Node CLI, and stdio MCP server for{' '}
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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
                <CopyCodeBlock
                  label={`${agentTarget} MCP Config`}
                  text={agentConfigSnippet}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
